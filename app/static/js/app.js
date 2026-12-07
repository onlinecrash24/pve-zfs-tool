// ---------------------------------------------------------------------------
// ZFS Tool – Frontend Application
// ---------------------------------------------------------------------------

let _csrfToken = sessionStorage.getItem("csrf_token") || "";

const API = {
    async _handle(r) {
        if (r.status === 401) { window.location.href = "/login"; throw new Error("Not authenticated"); }
        if (r.status === 403) { throw new Error("CSRF token invalid – please reload the page"); }
        return r.json();
    },
    _headers(extra) {
        return { "Content-Type": "application/json", "X-CSRF-Token": _csrfToken, ...extra };
    },
    async get(url) {
        const r = await fetch(url);
        return this._handle(r);
    },
    async post(url, data) {
        const r = await fetch(url, {
            method: "POST",
            headers: this._headers(),
            body: JSON.stringify(data),
        });
        return this._handle(r);
    },
    async del(url, data) {
        const r = await fetch(url, {
            method: "DELETE",
            headers: this._headers(),
            body: JSON.stringify(data),
        });
        return this._handle(r);
    },
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let currentHost = null;
let currentView = "home";

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------
function toast(msg, type = "info") {
    const c = document.getElementById("toast-container");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    c.appendChild(el);
    setTimeout(() => el.remove(), 4000);
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------
// Dashboard auto-refresh. The numbers only change when the metrics sampler
// writes new rows, so polling faster than its interval just costs SSH round
// trips for identical data. A hidden tab is not refreshed at all; coming back
// to it reloads immediately, so a page left open overnight is current again
// the moment it is looked at.
let _dashTimer = null;

function stopDashboardRefresh() {
    if (_dashTimer) { clearTimeout(_dashTimer); _dashTimer = null; }
}

function scheduleDashboardRefresh(intervalSeconds, reload) {
    stopDashboardRefresh();
    const ms = Math.max(60, parseInt(intervalSeconds) || 900) * 1000;
    _dashTimer = setTimeout(() => {
        if (currentView !== "home") return stopDashboardRefresh();
        if (document.hidden) {
            // Catch up once the tab is looked at again.
            document.addEventListener("visibilitychange", function once() {
                document.removeEventListener("visibilitychange", once);
                if (currentView === "home") reload();
            });
            return;
        }
        reload();
    }, ms);
}

function navigate(view) {
    if (view !== "home") stopDashboardRefresh();
    currentView = view;
    document.querySelectorAll(".nav-item").forEach(n => n.classList.remove("active"));
    const el = document.querySelector(`[data-view="${view}"]`);
    if (el) el.classList.add("active");
    renderView();
}

function requireHost() {
    if (!currentHost) {
        toast(t("select_host_first"), "error");
        return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function h(tag, attrs = {}, children = []) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === "className") el.className = v;
        else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
        else el.setAttribute(k, v);
    }
    for (const c of (Array.isArray(children) ? children : [children])) {
        if (typeof c === "string") el.appendChild(document.createTextNode(c));
        else if (c) el.appendChild(c);
    }
    return el;
}

// Automatic snapshots: zfs-auto-snapshot's prefix, sanoid-style "autosnap",
// and "<label>-YYYY-MM-DD-HHMM" from bashclub-zsync's internal engine (the
// default for new zsync configs since 1.0.19). Mirrors is_auto_snapshot_name
// in zfs_commands.py -- the delete button stays hidden on all of them.
function isAutoSnapshotName(name) {
    return /^(?:zfs-auto-snap|autosnap)|^[A-Za-z0-9_]+-\d{4}-\d{2}-\d{2}-\d{4}$/.test(name || "");
}

// A snapshot with dependent clones: shown before the destroy refusal, and the
// reason zfs-auto-snapshot leaves it alone. Title carries the full list.
function heldByBadge(snap) {
    const clones = snap.clones || [];
    if (!clones.length) return null;
    const label = clones.length > 1 ? `${clones[0]} +${clones.length - 1}` : clones[0];
    return h("span", {
        className: "badge badge-degraded",
        style: "font-size:9px",
        title: clones.join(", ") + "\n" + t("snap_held_by_hint"),
    }, t("snap_held_by", label));
}

function healthBadge(status) {
    const s = (status || "").toUpperCase();
    let cls = "badge-online";
    if (s === "DEGRADED") cls = "badge-degraded";
    else if (s !== "ONLINE" && s !== "HEALTHY") cls = "badge-offline";
    return h("span", { className: `badge ${cls}` }, s);
}

function statusBadge(status) {
    const s = (status || "").toLowerCase();
    const cls = s === "running" ? "badge-running" : "badge-stopped";
    return h("span", { className: `badge ${cls}` }, status);
}

function setContent(html) {
    document.getElementById("main-view").innerHTML = "";
    if (typeof html === "string") {
        document.getElementById("main-view").innerHTML = html;
    } else {
        document.getElementById("main-view").appendChild(html);
    }
}

function loading() {
    return `<div class="loading-placeholder"><span class="spinner"></span> ${t("loading")}</div>`;
}

// ---------------------------------------------------------------------------
// i18n: Update sidebar labels
// ---------------------------------------------------------------------------
function updateSidebarLanguage() {
    document.querySelectorAll("[data-i18n]").forEach(el => {
        const key = el.dataset.i18n;
        el.textContent = t(key);
    });
    // Update host selector placeholder
    const hostSel = document.getElementById("host-select");
    if (hostSel && hostSel.options.length > 0) {
        hostSel.options[0].textContent = t("select_host");
    }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

async function renderView() {
    const map = {
        home: viewHome,
        hosts: viewHosts,
        pools: viewPools,
        datasets: viewDatasets,
        snapshots: viewSnapshots,
        "snapshot-check": viewSnapshotCheck,
        replication: viewReplication,
        miyagi: viewMiyagi,
        dr: viewDR,
        "config-restore": viewConfigRestore,
        inventory: viewInventory,
        migrate: viewMigrate,
        guests: viewGuests,
        health: viewHealth,
        metrics: viewMetrics,
        audit: viewAudit,
        notifications: viewNotifications,
        ai: viewAI,
    };
    const fn = map[currentView] || viewHome;
    await fn();
}

// Poll a long-running replication-style task. Used by the replication
// view, the DR view (reverse-sync) and any future async flow that
// publishes via app/tasks.py. Calls onTick(rec) on every progress
// update, onDone(rec) on completion, onError(msg) on failure / timeout.
// Polling backs off from 2s → 5s after the first minute so a multi-hour
// first-sync doesn't hammer the server.
function pollReplicationTask(taskId, { onTick, onDone, onError, maxSeconds = 8 * 3600 } = {}) {
    const started = Date.now();
    let interval = 2000;
    let lastProgress = "";
    const tick = async () => {
        try {
            const rec = await API.get("/api/replication/task?id=" + encodeURIComponent(taskId));
            if (rec.progress && rec.progress !== lastProgress) {
                lastProgress = rec.progress;
                if (onTick) onTick(rec);
            }
            if (rec.status === "done") { if (onDone) onDone(rec); return; }
            if (rec.status === "error") { if (onError) onError(rec.error || "task error"); return; }
            if ((Date.now() - started) > maxSeconds * 1000) {
                if (onError) onError("task polling timed out"); return;
            }
            if ((Date.now() - started) > 60 * 1000) interval = 5000;
            setTimeout(tick, interval);
        } catch (e) {
            if (onError) onError(e.message || "task poll failed");
        }
    };
    tick();
}


// -- Home ------------------------------------------------------------------
async function viewHome() {
    setContent(loading());
    const key = await API.get("/api/public-key");
    const hosts = await API.get("/api/hosts");

    const container = h("div");

    // Header. The version sits next to the title so the first question in any
    // bug report -- "which version are you on?" -- is answered before it is
    // asked. Baked into the image by CI, so it cannot claim a release it is not.
    const title = h("h2", {}, t("home_title"));
    const appVersion = document.documentElement.dataset.appVersion || "";
    if (appVersion) {
        title.appendChild(h("span", {
            style: "margin-left:10px;font-size:13px;font-weight:400;color:var(--text-secondary)",
        }, appVersion));
    }
    container.appendChild(h("div", { className: "page-header" }, [
        title,
        h("p", {}, t("home_subtitle")),
    ]));

    // SSH Key
    const keyCard = h("div", { className: "card" });
    keyCard.appendChild(h("div", { className: "card-header" }, [
        h("span", {}, t("ssh_public_key")),
        h("div", { style: "display:flex;gap:6px" }, [
            h("button", { className: "btn btn-sm btn-warning", onClick: () => rotateSshKey() }, t("ssh_rotate_btn")),
            h("button", { className: "btn btn-sm btn-primary", onClick: () => copyKey(key.key) }, t("copy")),
        ]),
    ]));
    const keyBody = h("div", { className: "card-body" });
    if (key.key) {
        const pre = h("div", { className: "key-display", id: "ssh-key-display" }, key.key);
        keyBody.appendChild(pre);
        keyBody.appendChild(h("p", {
            style: "margin-top:10px;font-size:13px;color:var(--text-secondary)"
        }, t("ssh_key_hint")));
    } else {
        keyBody.appendChild(h("p", {}, t("no_ssh_key")));
    }
    keyCard.appendChild(keyBody);
    container.appendChild(keyCard);

    // Live dashboard (replaces the old hardcoded stat tiles)
    if (hosts.length > 0) {
        const dashMount = h("div", { style: "margin-top:16px" }, loading());
        container.appendChild(dashMount);
        // Async — don't block rest of page
        const loadDash = async () => {
            try {
                const d = await API.get("/api/dashboard");
                if (currentView !== "home" || !document.body.contains(dashMount)) return;
                dashMount.innerHTML = "";
                dashMount.appendChild(_renderDashboard(d));
                scheduleDashboardRefresh(d.sample_interval_seconds, loadDash);
            } catch (e) {
                dashMount.innerHTML = `<p class="muted">${escapeHtml(e.message || "Dashboard load failed")}</p>`;
            }
        };
        loadDash();
    }

    // Feature overview
    const featureCard = h("div", { className: "card", style: "margin-top:16px" });
    featureCard.appendChild(h("div", { className: "card-header" }, t("features")));
    const featureBody = h("div", { className: "card-body" });
    featureBody.innerHTML = `
        <div class="grid grid-3" style="gap:20px">
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_pools_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_pools_1"))}</li>
                    <li>${escapeHtml(t("feat_pools_2"))}</li>
                    <li>${escapeHtml(t("feat_pools_3"))}</li>
                    <li>${escapeHtml(t("feat_pools_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_snaps_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_snaps_1"))}</li>
                    <li>${escapeHtml(t("feat_snaps_2"))}</li>
                    <li>${escapeHtml(t("feat_snaps_3"))}</li>
                    <li>${escapeHtml(t("feat_snaps_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_pve_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_pve_1"))}</li>
                    <li>${escapeHtml(t("feat_pve_2"))}</li>
                    <li>${escapeHtml(t("feat_pve_3"))}</li>
                    <li>${escapeHtml(t("feat_pve_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_repl_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_repl_1"))}</li>
                    <li>${escapeHtml(t("feat_repl_2"))}</li>
                    <li>${escapeHtml(t("feat_repl_3"))}</li>
                    <li>${escapeHtml(t("feat_repl_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_dr_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_dr_1"))}</li>
                    <li>${escapeHtml(t("feat_dr_2"))}</li>
                    <li>${escapeHtml(t("feat_dr_3"))}</li>
                    <li>${escapeHtml(t("feat_dr_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_health_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_health_1"))}</li>
                    <li>${escapeHtml(t("feat_health_2"))}</li>
                    <li>${escapeHtml(t("feat_health_3"))}</li>
                    <li>${escapeHtml(t("feat_health_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_backup_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_backup_1"))}</li>
                    <li>${escapeHtml(t("feat_backup_2"))}</li>
                    <li>${escapeHtml(t("feat_backup_3"))}</li>
                    <li>${escapeHtml(t("feat_backup_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_cr_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_cr_1"))}</li>
                    <li>${escapeHtml(t("feat_cr_2"))}</li>
                    <li>${escapeHtml(t("feat_cr_3"))}</li>
                    <li>${escapeHtml(t("feat_cr_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_notify_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_notify_1"))}</li>
                    <li>${escapeHtml(t("feat_notify_2"))}</li>
                    <li>${escapeHtml(t("feat_notify_3"))}</li>
                    <li>${escapeHtml(t("feat_notify_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_ai_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_ai_1"))}</li>
                    <li>${escapeHtml(t("feat_ai_2"))}</li>
                    <li>${escapeHtml(t("feat_ai_3"))}</li>
                    <li>${escapeHtml(t("feat_ai_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_monitor_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_monitor_1"))}</li>
                    <li>${escapeHtml(t("feat_monitor_2"))}</li>
                    <li>${escapeHtml(t("feat_monitor_3"))}</li>
                    <li>${escapeHtml(t("feat_monitor_4"))}</li>
                </ul>
            </div>
            <div>
                <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("feat_auth_title"))}</h4>
                <ul style="font-size:13px;color:var(--text-secondary);line-height:1.8;padding-left:18px">
                    <li>${escapeHtml(t("feat_auth_1"))}</li>
                    <li>${escapeHtml(t("feat_auth_2"))}</li>
                    <li>${escapeHtml(t("feat_auth_3"))}</li>
                </ul>
            </div>
        </div>
    `;
    featureCard.appendChild(featureBody);
    container.appendChild(featureCard);

    // Setup guide
    const setupCard = h("div", { className: "card", style: "margin-top:16px" });
    setupCard.appendChild(h("div", { className: "card-header" }, t("quick_setup")));
    const setupBody = h("div", { className: "card-body" });
    setupBody.innerHTML = `
        <ol style="font-size:13px;color:var(--text-secondary);line-height:2;padding-left:18px">
            <li>${t("setup_1")}</li>
            <li>${t("setup_2")}</li>
            <li>${t("setup_3")}</li>
            <li>${t("setup_4")}</li>
            <li>${t("setup_5")}</li>
        </ol>
    `;
    setupCard.appendChild(setupBody);
    container.appendChild(setupCard);

    setContent(container);
}

function makeStatCard(label, value, extra, valueStyle) {
    const card = h("div", { className: "stat-card" });
    card.appendChild(h("div", { className: "stat-label" }, label));
    card.appendChild(h("div", { className: "stat-value", style: valueStyle || "" }, String(value)));
    if (extra) card.appendChild(h("div", { style: "font-size:12px;color:var(--text-secondary);margin-top:4px" }, extra));
    return card;
}

// Traffic-light color for a value, using the same green/orange/red the
// dashboard tiles already use. Pass good >= warn thresholds (higher = better)
// or set higherIsBetter=false for metrics where lower is better.
function ampelColor(value, warn, good, higherIsBetter = true) {
    if (value == null || isNaN(value)) return "";
    const ok = higherIsBetter ? value >= good : value <= good;
    const mid = higherIsBetter ? value >= warn : value <= warn;
    if (ok) return "color:var(--success,#4caf50)";
    if (mid) return "color:#e67e22";
    return "color:var(--error,#f44336)";
}

function _renderDashboard(d) {
    const root = document.createElement("div");
    const agg = d.aggregate || {};

    // Aggregate tiles
    const tiles = h("div", { className: "grid grid-4", style: "gap:12px;margin-bottom:16px" });
    const tile = (label, value, sub, ok) => {
        const card = h("div", { className: "stat-card" });
        card.appendChild(h("div", { className: "stat-label" }, label));
        card.appendChild(h("div", {
            className: "stat-value",
            style: ok === false ? "color:var(--error,#f44336)" : (ok === true ? "color:var(--success,#4caf50)" : ""),
        }, String(value)));
        if (sub) card.appendChild(h("div", { style: "font-size:12px;color:var(--text-secondary);margin-top:4px" }, sub));
        return card;
    };
    tiles.appendChild(tile(t("dash_hosts"),
        `${agg.hosts_online || 0} / ${(agg.hosts_online || 0) + (agg.hosts_offline || 0) + (agg.hosts_standby || 0)}`,
        t("dash_hosts_online") + ((agg.hosts_standby || 0) > 0 ? ` · ${agg.hosts_standby} ${t("standby")}` : ""),
        (agg.hosts_offline || 0) === 0 ? true : false));
    tiles.appendChild(tile(t("dash_pools"),
        `${agg.pools_ok || 0} / ${agg.pools_total || 0}`,
        t("dash_pools_ok"),
        (agg.pools_degraded || 0) === 0 ? true : false));
    tiles.appendChild(tile(t("dash_capacity_warn").replace("{p}", String(agg.capacity_warn_pct ?? 70)),
        String(agg.pools_capacity_warn || 0),
        t("dash_capacity_warn_sub"),
        (agg.pools_capacity_warn || 0) === 0 ? true : ((agg.pools_capacity_warn || 0) > 0 ? false : undefined)));
    tiles.appendChild(tile(t("dash_forecast_critical"),
        String(agg.forecast_pools_critical || 0),
        t("dash_forecast_critical_sub"),
        (agg.forecast_pools_critical || 0) === 0 ? true : false));
    root.appendChild(tiles);

    // Say how fresh this is: with a 15-minute sampler, a page that silently
    // shows the same numbers for a while should not look broken.
    if (d.generated_at) {
        const mins = Math.round((d.sample_interval_seconds || 900) / 60);
        root.appendChild(h("div", {
            className: "muted",
            style: "font-size:11px;margin:-8px 0 12px 2px",
        }, t("dash_updated")
            .replace("{t}", new Date(d.generated_at * 1000).toLocaleTimeString())
            .replace("{m}", String(mins))));
    }

    const tiles2 = h("div", { className: "grid grid-3", style: "gap:12px;margin-bottom:16px" });
    tiles2.appendChild(tile(t("dash_stale_labels"),
        String(agg.stale_snap_labels || 0),
        t("dash_stale_labels_sub"),
        (agg.stale_snap_labels || 0) === 0 ? true : false));
    tiles2.appendChild(tile(t("dash_audit_failures"),
        String(agg.recent_audit_failures_24h || 0),
        t("dash_audit_failures_sub"),
        (agg.recent_audit_failures_24h || 0) === 0 ? true : false));
    tiles2.appendChild(tile(t("dash_pools_degraded"),
        String(agg.pools_degraded || 0),
        "",
        (agg.pools_degraded || 0) === 0 ? true : false));
    root.appendChild(tiles2);

    // Inline stale-snapshots block: when labels are behind schedule, show
    // WHERE -- the affected datasets per host:label with age/threshold --
    // right on the dashboard instead of hiding it behind a click.
    if ((agg.stale_snap_detail || []).length) {
        const staleCard = h("div", { className: "card", style: "margin-bottom:16px" });
        staleCard.appendChild(h("div", { className: "card-header" }, "⚠️ " + t("stale_block_title")));
        const staleBody = h("div", { className: "card-body" }, loading());
        staleCard.appendChild(staleBody);
        root.appendChild(staleCard);
        renderStaleSnapshotsBlock(staleBody, agg.stale_snap_detail);
    }

    // Per-host breakdown
    const hostsCard = h("div", { className: "card" });
    hostsCard.appendChild(h("div", { className: "card-header" }, t("dash_per_host")));
    const tbl = document.createElement("table");
    tbl.innerHTML = `<thead><tr>
        <th>${escapeHtml(t("name"))}</th>
        <th>${escapeHtml(t("status"))}</th>
        <th>${escapeHtml(t("dash_pool"))}</th>
        <th>${escapeHtml(t("dash_health"))}</th>
        <th>${escapeHtml(t("dash_cap"))}</th>
        <th>${escapeHtml(t("dash_free"))}</th>
        <th>${escapeHtml(t("dash_forecast"))}</th>
    </tr></thead>`;
    const tb = document.createElement("tbody");
    for (const host of (d.hosts || [])) {
        const pools = host.pools || [];
        if (pools.length === 0) {
            const tr = document.createElement("tr");
            const statusBadge = host.reachable === true ? `<span class="badge badge-online">${escapeHtml(t("online"))}</span>`
                : (host.standby && host.reachable === false) ? `<span class="badge badge-stopped" title="${escapeHtml(t("standby_hint"))}">${escapeHtml(t("standby"))}</span>`
                : host.reachable === false ? `<span class="badge badge-offline">${escapeHtml(t("offline"))}</span>`
                : `<span class="badge badge-stopped">${escapeHtml(t("unknown"))}</span>`;
            tr.innerHTML = `<td>${escapeHtml(host.name)}</td>
                <td>${statusBadge}</td>
                <td colspan="5" class="muted">${escapeHtml(t("dash_no_samples"))}</td>`;
            tb.appendChild(tr);
            continue;
        }
        pools.forEach((p, idx) => {
            const tr = document.createElement("tr");
            let nameCell = "", statusCell = "";
            if (idx === 0) {
                const statusBadge = host.reachable === true ? `<span class="badge badge-online">${escapeHtml(t("online"))}</span>`
                    : (host.standby && host.reachable === false) ? `<span class="badge badge-stopped" title="${escapeHtml(t("standby_hint"))}">${escapeHtml(t("standby"))}</span>`
                    : host.reachable === false ? `<span class="badge badge-offline">${escapeHtml(t("offline"))}</span>`
                    : `<span class="badge badge-stopped">${escapeHtml(t("unknown"))}</span>`;
                nameCell = `<td rowspan="${pools.length}">${escapeHtml(host.name)}</td>`;
                statusCell = `<td rowspan="${pools.length}">${statusBadge}</td>`;
            }
            const stale = !!p.stale;
            // Offline host: last sample can't be trusted as current -> show it
            // as "stale" rather than a confident green ONLINE, and drop the
            // capacity/forecast warning colors so a dead host doesn't alarm.
            const healthCls = stale ? "badge-stopped" :
                p.health === "ONLINE" ? "badge-online" :
                (p.health ? "badge-offline" : "badge-stopped");
            const healthTxt = stale ? t("dash_stale_pool") : (p.health || "?");
            const healthTitle = stale ? ` title="${escapeHtml(t("dash_stale_pool_hint", p.health || "?"))}"` : "";
            const capPct = p.cap_pct != null ? p.cap_pct.toFixed(0) + "%" : "—";
            const capClass = stale ? "color:var(--text-secondary)" :
                             (p.cap_pct != null && p.cap_pct >= 90) ? "color:var(--error,#f44336);font-weight:bold" :
                             (p.cap_pct != null && p.cap_pct >= 80) ? "color:#e67e22" : "";
            const free = p.free_bytes != null ? formatBytes(p.free_bytes) : "—";
            // Growth rate shown next to the projection: it reacts to what the
            // pool is doing now, while a days-until-full number of 400+ looks
            // static even when the trend has changed.
            const rate = p.forecast_bytes_per_day;
            const rateTxt = (rate != null && Math.abs(rate) >= 1024)
                ? `<div class="muted" style="font-size:11px">${rate > 0 ? "+" : "−"}${escapeHtml(formatBytes(Math.abs(rate)))}/${escapeHtml(t("dash_per_day"))}</div>`
                : "";
            let fc;
            if (p.forecast_days_until_full == null) {
                const why = t("forecast_why_" + (p.forecast_reason || "no_data"));
                fc = `<span class="muted" title="${escapeHtml(why)}">—</span>${rateTxt}`;
            } else {
                const d = p.forecast_days_until_full.toFixed(0) + " " + t("dash_days");
                const win = p.forecast_window_days
                    ? t("forecast_window").replace("{d}", String(p.forecast_window_days)) : "";
                const style = stale ? 'class="muted"'
                    : p.forecast_days_until_full < 30 ? 'style="color:var(--error,#f44336);font-weight:bold"'
                    : p.forecast_days_until_full < 90 ? 'style="color:#e67e22"' : "";
                fc = `<span ${style} title="${escapeHtml(win)}">${escapeHtml(d)}</span>${rateTxt}`;
            }
            tr.innerHTML = `${nameCell}${statusCell}
                <td style="font-family:monospace">${escapeHtml(p.pool)}</td>
                <td><span class="badge ${healthCls}"${healthTitle}>${escapeHtml(healthTxt)}</span></td>
                <td style="${capClass}">${capPct}</td>
                <td>${free}</td>
                <td>${fc}</td>`;
            tb.appendChild(tr);
        });
    }
    tbl.appendChild(tb);
    hostsCard.appendChild(tbl);
    root.appendChild(hostsCard);

    // Generated-at footer
    if (d.generated_at) {
        const foot = document.createElement("p");
        foot.className = "muted";
        foot.style.cssText = "font-size:11px;text-align:right;margin-top:6px";
        foot.textContent = `${t("dash_generated_at")}: ${new Date(d.generated_at * 1000).toLocaleString()}`;
        root.appendChild(foot);
    }
    return root;
}

function copyKey(key) {
    if (!key) return;
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(key).then(() => toast(t("key_copied"), "success"));
    } else {
        const ta = document.createElement("textarea");
        ta.value = key;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        try {
            document.execCommand("copy");
            toast(t("key_copied"), "success");
        } catch (e) {
            const el = document.getElementById("ssh-key-display");
            if (el) {
                const range = document.createRange();
                range.selectNodeContents(el);
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
                toast(t("key_selected"), "info");
            }
        }
        document.body.removeChild(ta);
    }
}

async function rotateSshKey() {
    if (!confirm(t("ssh_rotate_confirm"))) return;
    if (!confirm(t("ssh_rotate_confirm2"))) return;
    toast(t("ssh_rotate_running"), "info");
    let r;
    try {
        r = await API.post("/api/ssh-key/rotate", {});
    } catch (e) {
        toast(t("ssh_rotate_failed") + ": " + (e.message || e), "error");
        return;
    }
    // Build a results modal
    const body = document.createElement("div");
    if (r.success) {
        const ok = document.createElement("div");
        ok.style.cssText = "color:var(--success, #4caf50);font-weight:bold;margin-bottom:10px";
        ok.textContent = "✅ " + t("ssh_rotate_success");
        body.appendChild(ok);
    } else {
        const err = document.createElement("div");
        err.style.cssText = "color:var(--error, #f44336);font-weight:bold;margin-bottom:10px";
        err.textContent = "❌ " + (r.error || t("ssh_rotate_failed"));
        body.appendChild(err);
    }
    if (r.warning) {
        const w = document.createElement("div");
        w.style.cssText = "background:rgba(255,165,0,0.1);border-left:3px solid orange;padding:8px;margin-bottom:10px;font-size:13px";
        w.textContent = "⚠️ " + r.warning;
        body.appendChild(w);
    }
    if (r.note) {
        const n = document.createElement("div");
        n.style.cssText = "font-size:13px;color:var(--text-secondary);margin-bottom:10px";
        n.textContent = r.note;
        body.appendChild(n);
    }
    if (Array.isArray(r.results) && r.results.length) {
        const tbl = document.createElement("table");
        tbl.style.cssText = "width:100%;font-size:13px;border-collapse:collapse";
        tbl.innerHTML = `<thead><tr>
            <th style="text-align:left;padding:4px 8px">${escapeHtml(t("host"))}</th>
            <th style="text-align:center;padding:4px 8px">${escapeHtml(t("ssh_rotate_deploy"))}</th>
            <th style="text-align:center;padding:4px 8px">${escapeHtml(t("ssh_rotate_verify"))}</th>
            <th style="text-align:center;padding:4px 8px">${escapeHtml(t("ssh_rotate_cleanup"))}</th>
        </tr></thead>`;
        const tb = document.createElement("tbody");
        for (const res of r.results) {
            const tr = document.createElement("tr");
            const mark = (v) => v === true ? "✅" : v === false ? "❌" : "—";
            tr.innerHTML = `
                <td style="padding:4px 8px">${escapeHtml(res.name || res.host)}</td>
                <td style="text-align:center;padding:4px 8px" title="${escapeHtml(res.deploy_error || '')}">${mark(res.deploy)}</td>
                <td style="text-align:center;padding:4px 8px">${mark(res.verify)}</td>
                <td style="text-align:center;padding:4px 8px">${mark(res.cleanup)}</td>`;
            tb.appendChild(tr);
        }
        tbl.appendChild(tb);
        body.appendChild(tbl);
    }
    if (r.new_pubkey) {
        const lbl = document.createElement("div");
        lbl.style.cssText = "margin-top:12px;font-size:12px;color:var(--text-secondary)";
        lbl.textContent = t("ssh_rotate_new_key") + ":";
        body.appendChild(lbl);
        const pre = document.createElement("div");
        pre.className = "key-display";
        pre.style.cssText = "margin-top:4px;word-break:break-all;font-family:monospace;font-size:11px";
        pre.textContent = r.new_pubkey;
        body.appendChild(pre);
    }
    openModal(t("ssh_rotate_title"), body.outerHTML, null);
    // Refresh Home view to show new key
    if (r.success) {
        setTimeout(() => { if (currentView === "home") viewHome(); }, 500);
    }
}

// -- Hosts -----------------------------------------------------------------
async function viewHosts() {
    setContent(loading());
    const hosts = await API.get("/api/hosts");

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("host_management")),
        h("p", {}, t("host_subtitle")),
    ]));

    // Add host form
    const formCard = h("div", { className: "card" });
    formCard.appendChild(h("div", { className: "card-header" }, t("add_new_host")));
    const formBody = h("div", { className: "card-body" });
    formBody.innerHTML = `
        <div class="form-row">
            <div class="form-group"><label>${escapeHtml(t("name"))}</label><input class="form-control" id="host-name" placeholder="pve-node-1"></div>
            <div class="form-group"><label>${escapeHtml(t("address"))}</label><input class="form-control" id="host-addr" placeholder="192.168.1.10"></div>
            <div class="form-group"><label>${escapeHtml(t("port"))}</label><input class="form-control" id="host-port" value="22" type="number"></div>
            <div class="form-group"><label>${escapeHtml(t("user"))}</label><input class="form-control" id="host-user" value="root"></div>
        </div>
        <button class="btn btn-primary" id="add-host-btn" style="margin-top:8px">${escapeHtml(t("add_host"))}</button>
    `;
    formCard.appendChild(formBody);
    container.appendChild(formCard);

    // Hosts table
    const tableCard = h("div", { className: "card" });
    tableCard.appendChild(h("div", { className: "card-header" }, `${t("hosts")} (${hosts.length})`));
    if (hosts.length === 0) {
        tableCard.appendChild(h("div", { className: "empty-state" }, [
            h("div", { className: "icon" }, "\u{1F5A5}"),
            h("p", {}, t("no_hosts")),
        ]));
    } else {
        const table = h("table");
        table.appendChild(h("thead", {}, h("tr", {}, [
            h("th", {}, t("name")), h("th", {}, t("address")), h("th", {}, t("port")),
            h("th", {}, t("user")), h("th", {}, "PVE"),
            h("th", {}, t("status")), h("th", {}, t("actions")),
        ])));
        const tbody = h("tbody");
        for (const host of hosts) {
            const tr = h("tr");
            tr.appendChild(h("td", {}, [document.createTextNode(host.name), hostMuteBadge(host)]));
            tr.appendChild(h("td", {}, host.address));
            tr.appendChild(h("td", {}, String(host.port)));
            tr.appendChild(h("td", {}, host.user));
            // Product cell: the stored role renders instantly, the async probe
            // below refreshes it (and the version) without blocking the table.
            const prodTd = h("td", { id: `prod-pve-${host.address}` });
            prodTd.appendChild(_productBadge(host));
            tr.appendChild(prodTd);
            const statusTd = h("td");
            statusTd.appendChild(h("span", { className: "badge badge-stopped", id: `status-${host.address}`,
                "data-standby": host.standby ? "1" : "" }, t("unknown")));
            tr.appendChild(statusTd);
            const actionsTd = h("td");
            const btnGroup = h("div", { className: "btn-group" });
            btnGroup.appendChild(h("button", {
                className: "btn btn-sm btn-success",
                onClick: () => testHost(host.address),
            }, t("test")));
            // WOL: disabled until the async probe reports the host offline
            const wolBtn = h("button", {
                className: "btn btn-sm",
                id: `wol-${host.address}`,
                disabled: "disabled",
                style: "opacity:0.4",
                title: t("wol_only_offline"),
                onClick: () => wakeHost(host.address),
            }, t("wol_btn"));
            btnGroup.appendChild(wolBtn);
            btnGroup.appendChild(h("button", {
                className: "btn btn-sm" + (host.standby ? " btn-primary" : ""),
                title: t("standby_hint"),
                onClick: () => toggleStandby(host.address, !host.standby),
            }, t("standby")));
            btnGroup.appendChild(h("button", {
                className: "btn btn-sm" + (isHostMuted(host) ? " btn-primary" : ""),
                title: t("mute_hint"),
                onClick: () => toggleMute(host),
            }, t("mute_btn")));
            btnGroup.appendChild(h("button", {
                className: "btn btn-sm",
                onClick: () => openHostBackupModal(host),
            }, t("hb_backup")));
            btnGroup.appendChild(h("button", {
                className: "btn btn-sm btn-danger",
                onClick: () => deleteHost(host.address),
            }, t("remove")));
            actionsTd.appendChild(btnGroup);
            tr.appendChild(actionsTd);
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        tableCard.appendChild(table);
    }
    container.appendChild(tableCard);

    // Consolidated backups across all hosts.
    const allBackupsCard = h("div", { className: "card", style: "margin-top:16px" });
    const allBkRefresh = h("button", { className: "btn btn-sm" }, t("refresh"));
    allBackupsCard.appendChild(h("div", { className: "card-header" },
        [h("span", {}, t("hb_all_title")), allBkRefresh]));
    const allBkBody = h("div", { className: "card-body" }, loading());
    allBackupsCard.appendChild(allBkBody);
    container.appendChild(allBackupsCard);

    setContent(container);

    document.getElementById("add-host-btn").addEventListener("click", addHost);
    allBkRefresh.onclick = () => renderAllHostBackups(allBkBody);
    renderAllHostBackups(allBkBody);

    // Auto-probe each host in parallel so the "unknown" badge resolves
    // without requiring a manual click. Uses the same /api/hosts/test
    // endpoint as the Test button.
    for (const host of hosts) {
        _probeHostBadge(host.address);
        _probeHostProduct(host.address);
    }
}

// PVE version badge. Only PVE is shown: every host here has it (a standalone
// PBS cannot be registered), and a PBS installed alongside changes nothing
// about what this tool does with the node. Roles are stored in hosts.json at
// add time, so this renders without waiting for SSH; a host added before the
// detection existed (or forced in while unreachable) has no role and shows a
// dash until a probe succeeds.
function _productBadge(host) {
    const role = host.role || "unknown";
    if (!role.split("+").includes("pve")) {
        const dash = h("span", { style: "color:var(--text-secondary)" }, "—");
        if (role === "unknown") dash.title = t("hi_not_identified");
        return dash;
    }
    const wrap = h("span", {}, [h("span", { className: "badge badge-online" }, "PVE")]);
    if (host.pve_version) {
        wrap.appendChild(h("span", {
            style: "margin-left:6px;font-size:11px;color:var(--text-secondary)",
        }, host.pve_version));
    }
    return wrap;
}

async function _probeHostProduct(addr) {
    const cell = document.getElementById(`prod-pve-${addr}`);
    if (!cell) return;
    let identity;
    try {
        const r = await API.post("/api/hosts/identify", { address: addr });
        identity = r && r.identity;
    } catch (e) { return; }
    if (!identity || !identity.reachable) return;   // keep the stored value
    cell.innerHTML = "";
    cell.appendChild(_productBadge({
        role: identity.role,
        pve_version: identity.pve_version,
    }));
}

// Consolidated table of every stored host-config backup across all hosts.
async function renderAllHostBackups(mount) {
    mount.innerHTML = loading();
    let data;
    try { data = await API.get("/api/host-backup/list-all"); }
    catch (e) { mount.innerHTML = `<p class="muted">${escapeHtml(e.message || "")}</p>`; return; }
    const items = data.backups || [];
    if (!items.length) {
        mount.innerHTML = "";
        mount.appendChild(h("p", { className: "muted", style: "margin:0" }, t("hb_no_backups")));
        return;
    }
    const fmtBytes = (n) => n == null ? "—" : (n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(2) + " MB");
    const fmtDate = (ts) => ts ? new Date(ts * 1000).toLocaleString() : "—";

    const tbl = h("table", { className: "data-table", style: "margin:0;width:100%;font-size:13px" });
    tbl.appendChild(h("thead", {}, h("tr", {}, [
        h("th", {}, t("hb_col_host")),
        h("th", {}, t("hb_col_date")),
        h("th", {}, t("hb_col_size")),
        h("th", {}, "priv"),
        h("th", { style: "text-align:right" }, ""),
    ])));
    const tb = h("tbody");
    items.forEach(it => {
        const qs = "?host=" + encodeURIComponent(it.host_address);
        const dlBtn = h("button", { className: "btn btn-sm btn-primary", style: "margin-right:6px" }, t("hb_download"));
        dlBtn.onclick = () => window.open("/api/host-backup/download" + qs + "&file=" + encodeURIComponent(it.filename), "_blank");
        const delBtn = h("button", { className: "btn btn-sm btn-danger" }, t("delete_btn"));
        delBtn.onclick = async () => {
            if (!confirm(t("hb_delete_confirm"))) return;
            const dr = await API.post("/api/host-backup/delete" + qs, { filename: it.filename });
            if (dr.success) { toast(t("hb_deleted"), "success"); renderAllHostBackups(mount); }
            else toast(dr.error || t("failed"), "error");
        };
        tb.appendChild(h("tr", {}, [
            h("td", { style: "font-weight:600" }, [
                it.host_name,
                h("span", { style: "font-size:11px;color:var(--text-secondary);margin-left:6px" }, it.host_address),
            ]),
            h("td", {}, fmtDate(it.created_ts)),
            h("td", {}, fmtBytes(it.bytes)),
            h("td", {}, it.include_priv ? "⚠ yes" : "no"),
            h("td", { style: "text-align:right" }, [dlBtn, delBtn]),
        ]));
    });
    tbl.appendChild(tb);
    mount.innerHTML = "";
    mount.appendChild(tbl);
}

async function _probeHostBadge(addr) {
    const el = document.getElementById(`status-${addr}`);
    if (!el) return;
    el.textContent = t("testing");
    el.className = "badge badge-stopped";
    let online = false;
    try {
        const r = await API.post("/api/hosts/test", { address: addr });
        online = !!r.success;
        const standby = el.getAttribute("data-standby") === "1";
        el.textContent = online ? t("online") : (standby ? t("standby") : t("offline"));
        el.className = online ? "badge badge-online" : (standby ? "badge badge-stopped" : "badge badge-offline");
        if (!online && standby) el.title = t("standby_hint");
    } catch (e) {
        const standby = el.getAttribute("data-standby") === "1";
        el.textContent = standby ? t("standby") : t("offline");
        el.className = standby ? "badge badge-stopped" : "badge badge-offline";
    }
    // WOL only makes sense for an offline host
    const wolBtn = document.getElementById(`wol-${addr}`);
    if (wolBtn) {
        if (online) {
            wolBtn.setAttribute("disabled", "disabled");
            wolBtn.style.opacity = "0.4";
            wolBtn.title = t("wol_only_offline");
        } else {
            wolBtn.removeAttribute("disabled");
            wolBtn.style.opacity = "1";
            wolBtn.title = t("wol_hint");
        }
    }
}

// Per-host mute: every notification about this host is dropped, for every
// channel, until the expiry -- or until switched off. Monitoring, backups
// and replication checks keep running; only the messages stop. Expected
// Offline is the other switch: that one changes what the tool does.
function isHostMuted(host) {
    if (!host || !host.muted) return false;
    return !host.muted_until || host.muted_until * 1000 > Date.now();
}

function hostMuteBadge(host) {
    if (!isHostMuted(host)) return null;
    const label = host.muted_until
        ? t("mute_badge_until", new Date(host.muted_until * 1000).toLocaleString())
        : t("mute_badge");
    return h("span", { className: "badge badge-stopped", style: "margin-left:6px;font-size:9px",
                       title: t("mute_hint") }, label);
}

async function toggleMute(host) {
    if (isHostMuted(host)) {
        const r = await API.post("/api/hosts/mute", { address: host.address, enable: false });
        if (r && r.success) { toast(t("mute_off", host.name), "success"); viewHosts(); }
        else toast((r && r.message) || t("failed"), "error");
        return;
    }
    const body = `<p style="margin-bottom:10px">${escapeHtml(t("mute_intro"))}</p>
        <select id="mute-hours" class="form-control">
            <option value="24">${escapeHtml(t("mute_1d"))}</option>
            <option value="168" selected>${escapeHtml(t("mute_1w"))}</option>
            <option value="672">${escapeHtml(t("mute_4w"))}</option>
            <option value="">${escapeHtml(t("mute_forever"))}</option>
        </select>`;
    openModal(t("mute_title", host.name), body, async () => {
        const v = (document.getElementById("mute-hours") || {}).value;
        const r = await API.post("/api/hosts/mute", { address: host.address, enable: true,
                                                      hours: v ? parseInt(v, 10) : null });
        closeModal();
        if (r && r.success) { toast(t("mute_on", host.name), "success"); viewHosts(); }
        else toast((r && r.message) || t("failed"), "error");
    });
}

async function toggleStandby(addr, enable) {
    const r = await API.post("/api/hosts/standby", { address: addr, standby: enable });
    if (r && r.success) {
        toast(enable ? t("standby_on") : t("standby_off"), "success");
        viewHosts();
    } else {
        toast((r && r.message) || t("failed"), "error");
    }
}

async function wakeHost(addr) {
    const btn = document.getElementById(`wol-${addr}`);
    if (btn) btn.setAttribute("disabled", "disabled");
    const r = await API.post("/api/hosts/wol", { address: addr });
    if (btn) btn.removeAttribute("disabled");
    if (r && r.success) {
        const relaysOk = (r.relays || []).filter(x => x.ok).length;
        toast(t("wol_sent", String(relaysOk + (r.sent_local ? 1 : 0))), "success");
        // Re-probe after a boot-ish delay so the badge flips by itself
        setTimeout(() => _probeHostBadge(addr), 45000);
    } else {
        toast((r && r.error) || t("wol_failed"), "error");
    }
}

async function addHost() {
    const name = document.getElementById("host-name").value.trim();
    const addr = document.getElementById("host-addr").value.trim();
    const port = document.getElementById("host-port").value.trim();
    const user = document.getElementById("host-user").value.trim();
    if (!name || !addr) { toast(t("name_addr_required"), "error"); return; }
    const btn = document.getElementById("add-host-btn");
    if (btn) { btn.disabled = true; btn.textContent = t("hi_checking"); }
    let r;
    try {
        r = await API.post("/api/hosts", { name, address: addr, port, user });
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = t("add_host"); }
    }

    // Two refusals of a reachable host, both statements of fact with nothing to
    // override: a standalone backup server, or no Proxmox product at all.
    // Refused because it could not be asked is different -- offer to add anyway,
    // since an unreachable host is no proof of anything and this tool
    // deliberately supports hosts that are powered off most of the time.
    if (!r.success && r.code === "pbs_only") {
        toast(t("hi_reject_pbs_only", addr), "error");
        return;
    }
    if (!r.success && r.code === "not_proxmox") {
        toast(t("hi_reject_not_proxmox", addr), "error");
        return;
    }
    if (!r.success && r.code === "unverified") {
        const detail = (r.identity && r.identity.error) || "";
        if (!confirm(t("hi_unverified_confirm", addr, detail))) return;
        r = await API.post("/api/hosts", { name, address: addr, port, user, force: true });
    }
    toast(r.message, r.success ? "success" : "error");
    if (r.success) {
        loadHostSelector();
        viewHosts();
        const role = (r.identity && r.identity.role) || "";
        if (role.split("+").includes("pbs")) _showPbsColocatedNote(addr);
    }
}

// Shown once, right after a node that has PBS installed alongside PVE is added.
// Reaching it by SSH is no new risk -- managing PVE nodes that way is what this
// tool does. The observation is about someone else's architecture: a backup
// server sharing a machine with the node it backs up shares that machine's
// fate, so a failure or compromise takes the backups with it. Since only a
// node with PVE can be registered at all, this can only ever be the
// co-located case.
function _showPbsColocatedNote(addr) {
    const body = h("div", { style: "font-size:13px;line-height:1.6" });
    body.appendChild(h("p", { style: "margin-top:0" }, t("pbs_colocated_intro", addr)));
    body.appendChild(h("p", { style: "margin-bottom:0" }, t("pbs_colocated_risk")));
    openModal(t("pbs_colocated_title"), body.outerHTML, null);
}

async function testHost(addr) {
    const el = document.getElementById(`status-${addr}`);
    if (el) { el.textContent = t("testing"); el.className = "badge badge-stopped"; }
    const r = await API.post("/api/hosts/test", { address: addr });
    if (el) {
        el.textContent = r.success ? t("online") : t("offline");
        el.className = `badge ${r.success ? "badge-online" : "badge-offline"}`;
    }
    toast(r.message, r.success ? "success" : "error");
}

async function deleteHost(addr) {
    if (!confirm(t("remove_host_confirm", addr))) return;
    const r = await API.del("/api/hosts", { address: addr });
    toast(r.message, r.success ? "success" : "error");
    loadHostSelector();
    viewHosts();
}

// Host config backup modal: create now, schedule, and the stored-backup list.
function openHostBackupModal(host) {
    const addr = host.address;
    const qs = "?host=" + encodeURIComponent(addr);
    const fmtBytes = (n) => {
        if (n == null) return "—";
        if (n < 1024) return n + " B";
        if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
        return (n / 1048576).toFixed(2) + " MB";
    };
    const fmtDate = (ts) => ts ? new Date(ts * 1000).toLocaleString() : "—";
    const weekdays = t("ai_weekdays").split(",");

    const body = h("div");

    // Security warning
    body.appendChild(h("div", {
        style: "padding:10px;background:rgba(220,53,69,0.08);border:1px solid var(--danger);border-radius:6px;font-size:12px;margin-bottom:14px"
    }, [
        h("b", { style: "color:var(--danger)" }, "⚠ " + t("hb_security_title")),
        h("div", { style: "color:var(--text-secondary);margin-top:4px" }, t("hb_security_text")),
    ]));

    // --- Create now ---
    const createCard = h("div", { className: "card", style: "margin-bottom:14px" });
    createCard.appendChild(h("div", { className: "card-header" }, t("hb_create_now")));
    const createBody = h("div", { className: "card-body" });
    const privCb = h("input", { type: "checkbox" });
    const createBtn = h("button", { className: "btn btn-primary" }, t("hb_create_btn"));
    const createStatus = h("span", { style: "font-size:12px;color:var(--text-secondary);margin-left:8px" });
    createBody.appendChild(h("label", { style: "display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;margin-bottom:10px" }, [
        privCb, h("span", {}, t("hb_include_priv")),
    ]));
    createBody.appendChild(h("div", { style: "display:flex;align-items:center" }, [createBtn, createStatus]));
    createCard.appendChild(createBody);
    body.appendChild(createCard);

    // --- Schedule ---
    const schedCard = h("div", { className: "card", style: "margin-bottom:14px" });
    schedCard.appendChild(h("div", { className: "card-header" }, t("hb_schedule")));
    const schedBody = h("div", { className: "card-body" }, loading());
    schedCard.appendChild(schedBody);
    body.appendChild(schedCard);

    // --- Backup list ---
    const listCard = h("div", { className: "card" });
    const listRefresh = h("button", { className: "btn btn-sm" }, t("refresh"));
    listCard.appendChild(h("div", { className: "card-header" }, [h("span", {}, t("hb_existing")), listRefresh]));
    const listBody = h("div", { className: "card-body" }, loading());
    listCard.appendChild(listBody);
    body.appendChild(listCard);

    async function refreshList() {
        listBody.innerHTML = loading();
        try {
            const r = await API.get("/api/host-backup/list" + qs);
            const items = r.backups || [];
            if (!items.length) {
                listBody.innerHTML = "";
                listBody.appendChild(h("p", { className: "muted", style: "margin:0" }, t("hb_no_backups")));
                return;
            }
            const tbl = h("table", { className: "data-table", style: "margin:0;width:100%;font-size:13px" });
            tbl.appendChild(h("thead", {}, h("tr", {}, [
                h("th", {}, t("hb_col_date")),
                h("th", {}, t("hb_col_size")),
                h("th", {}, "priv"),
                h("th", { style: "text-align:right" }, ""),
            ])));
            const tb = h("tbody");
            items.forEach(it => {
                const dlBtn = h("button", { className: "btn btn-sm btn-primary", style: "margin-right:6px" }, t("hb_download"));
                dlBtn.onclick = () => window.open("/api/host-backup/download" + qs + "&file=" + encodeURIComponent(it.filename), "_blank");
                const delBtn = h("button", { className: "btn btn-sm btn-danger" }, t("delete_btn"));
                delBtn.onclick = async () => {
                    if (!confirm(t("hb_delete_confirm"))) return;
                    const dr = await API.post("/api/host-backup/delete" + qs, { filename: it.filename });
                    if (dr.success) { toast(t("hb_deleted"), "success"); refreshList(); }
                    else toast(dr.error || t("failed"), "error");
                };
                tb.appendChild(h("tr", {}, [
                    h("td", {}, fmtDate(it.created_ts)),
                    h("td", {}, fmtBytes(it.bytes)),
                    h("td", {}, it.include_priv ? "⚠ yes" : "no"),
                    h("td", { style: "text-align:right" }, [dlBtn, delBtn]),
                ]));
            });
            tbl.appendChild(tb);
            listBody.innerHTML = "";
            listBody.appendChild(tbl);
        } catch (e) { listBody.innerHTML = `<p class="muted">${escapeHtml(e.message || "")}</p>`; }
    }
    listRefresh.onclick = refreshList;

    createBtn.onclick = async () => {
        createBtn.disabled = true;
        createStatus.textContent = t("hb_creating");
        try {
            const r = await API.post("/api/host-backup/create" + qs, { include_priv: privCb.checked });
            if (r.success) {
                toast(t("hb_created").replace("{size}", fmtBytes(r.bytes)), "success");
                createStatus.textContent = "";
                refreshList();
            } else {
                toast(r.error || t("failed"), "error");
                createStatus.textContent = "";
            }
        } catch (e) { toast(e.message, "error"); createStatus.textContent = ""; }
        finally { createBtn.disabled = false; }
    };

    async function renderSchedule() {
        let s;
        try { s = await API.get("/api/host-backup/schedule" + qs); }
        catch (e) { schedBody.innerHTML = `<p class="muted">${escapeHtml(e.message || "")}</p>`; return; }
        schedBody.innerHTML = "";
        const enabledCb = h("input", { type: "checkbox" }); enabledCb.checked = !!s.enabled;
        const intervalSel = h("select", { className: "form-control" }, [
            h("option", { value: "daily" }, t("ai_schedule_daily")),
            h("option", { value: "weekly" }, t("ai_schedule_weekly")),
            h("option", { value: "monthly" }, t("hb_monthly")),
        ]);
        intervalSel.value = s.interval || "weekly";
        const hourInput = h("input", { type: "number", min: "0", max: "23", className: "form-control", value: String(s.hour ?? 3) });
        const weekdaySel = h("select", { className: "form-control" },
            weekdays.map((d, i) => h("option", { value: String(i) }, d)));
        weekdaySel.value = String(s.weekday ?? 0);
        const keepInput = h("input", { type: "number", min: "0", max: "1000", className: "form-control", value: String(s.keep ?? 8) });
        const schedPrivCb = h("input", { type: "checkbox" }); schedPrivCb.checked = !!s.include_priv;
        const weekdayWrap = h("div", {}, [
            h("label", {}, t("ai_schedule_weekday")), weekdaySel,
        ]);
        const updateWeekdayVis = () => { weekdayWrap.style.display = intervalSel.value === "weekly" ? "" : "none"; };
        intervalSel.onchange = updateWeekdayVis;

        const grid = h("div", { className: "grid grid-2", style: "gap:12px" }, [
            h("div", { style: "grid-column:1/-1" }, h("label", { style: "display:flex;align-items:center;gap:8px;cursor:pointer" }, [
                enabledCb, h("span", {}, t("hb_schedule_enable")),
            ])),
            h("div", {}, [h("label", {}, t("ai_schedule_interval")), intervalSel]),
            h("div", {}, [h("label", {}, t("ai_schedule_hour")), hourInput]),
            weekdayWrap,
            h("div", {}, [h("label", {}, t("hb_keep")), keepInput]),
            h("div", { style: "grid-column:1/-1" }, h("label", { style: "display:flex;align-items:center;gap:8px;cursor:pointer" }, [
                schedPrivCb, h("span", {}, t("hb_include_priv")),
            ])),
        ]);
        schedBody.appendChild(grid);
        updateWeekdayVis();
        const saveBtn = h("button", { className: "btn btn-primary", style: "margin-top:12px" }, t("save"));
        const saveStatus = h("span", { style: "font-size:12px;margin-left:8px;color:var(--text-secondary)" });
        saveBtn.onclick = async () => {
            saveBtn.disabled = true;
            try {
                const r = await API.post("/api/host-backup/schedule" + qs, {
                    enabled: enabledCb.checked,
                    interval: intervalSel.value,
                    hour: parseInt(hourInput.value, 10) || 0,
                    weekday: parseInt(weekdaySel.value, 10) || 0,
                    keep: parseInt(keepInput.value, 10) || 0,
                    include_priv: schedPrivCb.checked,
                });
                toast(r.success ? t("hb_schedule_saved") : t("failed"), r.success ? "success" : "error");
            } catch (e) { toast(e.message, "error"); }
            finally { saveBtn.disabled = false; }
        };
        schedBody.appendChild(h("div", { style: "margin-top:4px" }, [saveBtn, saveStatus]));
    }

    openModal(t("hb_title").replace("{host}", host.name || addr), "");
    const mb = document.getElementById("modal-body");
    const mf = document.getElementById("modal-footer");
    mb.innerHTML = ""; mb.appendChild(body);
    mf.innerHTML = "";
    mf.appendChild(h("button", { className: "btn", onClick: closeModal }, t("close")));
    const modal = document.querySelector("#modal-overlay .modal");
    if (modal) modal.style.maxWidth = "720px";
    renderSchedule();
    refreshList();
}

// Switch the active host and jump to its Snapshot Check view.
function gotoSnapshotCheckForHost(addr) {
    const sel = document.getElementById("host-select");
    if (sel) sel.value = addr;
    currentHost = addr;
    closeModal();
    navigate("snapshot-check");
}

// Inline "where do I find them" block for the dashboard: for every host the
// monitor flagged with stale labels, fetch its Snapshot Check analysis and
// list the affected datasets per label (with age + threshold). Each host gets
// an "Open Snapshot Check" shortcut.
async function renderStaleSnapshotsBlock(mount, detail) {
    const addrs = [...new Set((detail || []).map(d => d.host_address))];
    const nameByAddr = {};
    (detail || []).forEach(d => { nameByAddr[d.host_address] = d.host_name || d.host_address; });

    mount.innerHTML = "";
    mount.appendChild(h("p", { style: "font-size:13px;color:var(--text-secondary);margin:0 0 12px 0" },
        t("stale_block_intro")));

    // Fetch each affected host's snapshot-check in parallel (cached server-side).
    const results = await Promise.all(addrs.map(async (addr) => {
        try {
            const d = await API.get("/api/health/snapshot-check?host=" + encodeURIComponent(addr));
            return { addr, data: d };
        } catch (e) {
            return { addr, error: e.message || "failed" };
        }
    }));

    results.forEach(({ addr, data, error }) => {
        const hostName = nameByAddr[addr] || addr;
        const card = h("div", { style: "border:1px solid var(--border);border-radius:8px;padding:12px;margin-bottom:10px" });
        card.appendChild(h("div", { style: "display:flex;justify-content:space-between;align-items:center;margin-bottom:8px" }, [
            h("span", { style: "font-weight:600" }, [
                hostName, h("span", { style: "font-size:11px;color:var(--text-secondary);margin-left:6px" }, addr),
            ]),
            h("button", { className: "btn btn-sm btn-primary", onClick: () => gotoSnapshotCheckForHost(addr) }, t("stale_block_open")),
        ]));

        if (error) {
            card.appendChild(h("p", { className: "muted", style: "margin:0" }, error));
            mount.appendChild(card);
            return;
        }

        // Collect stale datasets across all labels for this host.
        const perLabel = (data && data.per_label) || {};
        let any = false;
        Object.keys(perLabel).forEach(label => {
            const stale = (perLabel[label].stale_datasets || []).filter(s => !s.note);
            if (!stale.length) return;
            any = true;
            card.appendChild(h("div", { style: "font-size:12px;font-weight:600;color:var(--warning,#d4a017);margin:6px 0 4px" },
                label + " — " + stale.length + " " + t("stale_block_datasets")));
            const tbl = h("table", { className: "data-table", style: "margin:0 0 6px 0;width:100%;font-size:12px" });
            tbl.appendChild(h("thead", {}, h("tr", {}, [
                h("th", {}, t("stale_block_dataset")),
                h("th", { style: "width:120px;text-align:right" }, t("stale_block_age")),
                h("th", { style: "width:120px;text-align:right" }, t("stale_block_threshold")),
            ])));
            const tb = h("tbody");
            stale.forEach(s => {
                tb.appendChild(h("tr", {}, [
                    h("td", { style: "font-family:monospace" }, s.dataset || "—"),
                    h("td", { style: "text-align:right" }, s.age || s.newest_age_human || "—"),
                    h("td", { style: "text-align:right;color:var(--text-secondary)" }, s.threshold || "—"),
                ]));
            });
            tbl.appendChild(tb);
            card.appendChild(tbl);
        });
        if (!any) {
            card.appendChild(h("p", { className: "muted", style: "margin:0;font-size:12px" }, t("stale_block_cleared")));
        }
        mount.appendChild(card);
    });
}


// -- Pools -----------------------------------------------------------------
async function viewPools() {
    if (!requireHost()) return;
    setContent(loading());
    const pools = await API.get(`/api/pools?host=${currentHost}`);

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("zfs_pools")),
        h("p", {}, t("pools_on", currentHost)),
    ]));

    if (pools.length === 0) {
        container.appendChild(h("div", { className: "card" }, h("div", { className: "empty-state" }, t("no_pools"))));
    }

    // Pool overview
    const statsGrid = h("div", { className: "grid grid-4" });
    for (const pool of pools) {
        const card = h("div", { className: "stat-card", style: "cursor:pointer", onClick: () => showPoolDetail(pool.name) });
        card.appendChild(h("div", { className: "stat-label" }, pool.name));
        card.appendChild(h("div", { style: "display:flex;align-items:center;gap:8px;margin-top:6px" }, [
            healthBadge(pool.health),
            h("span", { className: "badge badge-stopped", id: `upgrade-badge-${pool.name}`, style: "display:none" }, t("upgrade")),
        ]));
        // Traffic light: capacity green <80 / orange 80-89 / red >=90,
        // fragmentation green <50 / orange 50-79 / red >=80.
        const capStyle = ampelColor(parseFloat(pool.cap), 89, 79, false);
        const fragStyle = ampelColor(parseFloat(pool.frag), 79, 49, false);
        card.appendChild(h("div", { style: "margin-top:8px;font-size:13px;color:var(--text-secondary)" }, [
            `${pool.alloc} / ${pool.size} used (`,
            h("span", { style: capStyle }, pool.cap),
            ")",
        ]));
        card.appendChild(h("div", { style: "margin-top:4px;font-size:12px;color:var(--text-secondary)" }, [
            "Frag: ",
            h("span", { style: fragStyle }, pool.frag),
            ` | Dedup: ${pool.dedup}`,
        ]));
        statsGrid.appendChild(card);
    }
    container.appendChild(statsGrid);

    // Pool table
    const tableCard = h("div", { className: "card", style: "margin-top:16px" });
    tableCard.appendChild(h("div", { className: "card-header" }, t("all_pools")));
    const table = h("table");
    table.appendChild(h("thead", {}, h("tr", {}, [
        h("th", {}, t("name")), h("th", {}, t("size")), h("th", {}, t("alloc")),
        h("th", { title: t("pool_snap_space_hint") }, t("pool_snap_space")),
        h("th", {}, t("free")), h("th", {}, t("frag")), h("th", {}, t("cap")),
        h("th", {}, t("health")), h("th", {}, t("actions")),
    ])));
    const tbody = h("tbody");
    for (const pool of pools) {
        const tr = h("tr");
        tr.appendChild(h("td", {}, h("strong", {}, pool.name)));
        tr.appendChild(h("td", {}, pool.size));
        tr.appendChild(h("td", {}, pool.alloc));
        // Filled in below once the snapshot space is known -- one extra query
        // for the whole table rather than one per pool.
        tr.appendChild(h("td", { className: "pool-snapspace", "data-pool": pool.name }, "…"));
        tr.appendChild(h("td", {}, pool.free));
        tr.appendChild(h("td", { style: ampelColor(parseFloat(pool.frag), 79, 49, false) }, pool.frag));
        tr.appendChild(h("td", { style: ampelColor(parseFloat(pool.cap), 89, 79, false) }, pool.cap));
        const htd = h("td"); htd.appendChild(healthBadge(pool.health)); tr.appendChild(htd);
        const actTd = h("td");
        const bg = h("div", { className: "btn-group" });
        bg.appendChild(h("button", { className: "btn btn-sm", onClick: () => showPoolDetail(pool.name) }, t("details")));
        bg.appendChild(h("button", { className: "btn btn-sm btn-warning", onClick: () => scrubPool(pool.name) }, t("scrub")));
        bg.appendChild(h("button", { className: "btn btn-sm", title: t("trim_hint"),
                                     onClick: () => trimPool(pool.name) }, t("trim")));
        bg.appendChild(h("button", { className: "btn btn-sm", onClick: () => showPoolHistory(pool.name) }, t("history")));
        const upgradeBtn = h("button", {
            className: "btn btn-sm",
            id: `upgrade-btn-${pool.name}`,
            onClick: () => upgradePool(pool.name),
            disabled: "true",
        }, t("upgrade"));
        upgradeBtn.style.opacity = "0.4";
        bg.appendChild(upgradeBtn);
        actTd.appendChild(bg);
        tr.appendChild(actTd);
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableCard.appendChild(table);
    container.appendChild(tableCard);

    setContent(container);

    // One query fills the snapshot-space column for every pool.
    API.get("/api/snapshots/space?host=" + encodeURIComponent(currentHost)).then(r => {
        const byPool = (r && r.by_pool) || {};
        document.querySelectorAll(".pool-snapspace").forEach(td => {
            const bytes = byPool[td.dataset.pool];
            td.textContent = bytes === undefined ? "—" : formatBytes(bytes);
        });
    }).catch(() => {
        document.querySelectorAll(".pool-snapspace").forEach(td => { td.textContent = "—"; });
    });

    for (const pool of pools) {
        checkPoolUpgrade(pool.name);
    }
}

// The pool's structure, and what each tier's loss would actually cost.
//
// `zpool status` shows all of this as text, but reading a device tree is not
// the same as being told that the single NVMe under "special" holds the
// metadata for every disk above it -- lose it and the whole pool goes, while
// it reports ONLINE until the second it doesn't. That is the one thing the raw
// output never says out loud.
function _poolTopologyHtml(topo) {
    if (!topo || !(topo.vdevs || []).length) return "";
    const tierLabel = {
        data: t("topo_tier_data"), log: t("topo_tier_log"),
        cache: t("topo_tier_cache"), special: t("topo_tier_special"),
        dedup: t("topo_tier_dedup"), spare: t("topo_tier_spare"),
    };
    const rows = topo.vdevs.map(v => {
        const bad = (topo.findings || []).find(f => f.vdev === v.name && f.tier === v.tier);
        const red = v.redundancy === "none"
            ? `<span style="color:${bad ? (bad.severity === "crit" ? "var(--danger)" : "var(--warning,#d29922)") : "var(--text-secondary)"}">${escapeHtml(t("topo_no_redundancy"))}</span>`
            : escapeHtml(v.redundancy);
        return `<tr>
            <td>${escapeHtml(tierLabel[v.tier] || v.tier)}</td>
            <td style="font-family:monospace;font-size:12px">${escapeHtml(v.name)}</td>
            <td>${red}</td>
            <td style="font-family:monospace;font-size:11px;color:var(--text-secondary)">${escapeHtml((v.devices || []).join(", "))}</td>
        </tr>`;
    }).join("");

    const notes = (topo.findings || []).map(f => {
        const crit = f.severity === "crit";
        const msg = f.reason === "pool_loss"
            ? t("topo_warn_pool_loss", f.vdev, tierLabel[f.tier] || f.tier)
            : t("topo_warn_sync_writes", f.vdev);
        return `<div style="margin-top:8px;padding:10px;border-radius:6px;font-size:12px;
             background:${crit ? "rgba(248,81,73,0.10)" : "rgba(210,153,34,0.10)"};
             border:1px solid ${crit ? "var(--danger)" : "var(--warning,#d29922)"}">
            <b style="color:${crit ? "var(--danger)" : "var(--warning,#d29922)"}">${crit ? "✗" : "⚠"}</b>
            ${escapeHtml(msg)}</div>`;
    }).join("");

    return `
        <h4 style="margin:16px 0 8px">${escapeHtml(t("topo_title"))}</h4>
        <table><thead><tr>
            <th>${escapeHtml(t("topo_col_tier"))}</th>
            <th>${escapeHtml(t("topo_col_vdev"))}</th>
            <th>${escapeHtml(t("topo_col_redundancy"))}</th>
            <th>${escapeHtml(t("topo_col_devices"))}</th>
        </tr></thead><tbody>${rows}</tbody></table>
        ${notes}`;
}

async function showPoolDetail(pool) {
    const rendered = await openModalAsync(`Pool: ${pool}`, async () => {
        const qs = `host=${encodeURIComponent(currentHost)}&pool=${encodeURIComponent(pool)}`;
        const [status, iostat, props] = await Promise.all([
            API.get(`/api/pools/status?${qs}`),
            API.get(`/api/pools/iostat?${qs}`),
            API.get(`/api/pools/props?${qs}`),
        ]);
        const propRow = (key, label, hint) => {
            const val = props[key];
            const known = val === "on" || val === "off";
            const on = val === "on";
            const ctrl = known
                ? `<button class="btn btn-sm ${on ? "btn-success" : ""}" id="poolprop-${key}" data-cur="${val}">${on ? "on" : "off"}</button>`
                : `<span style="color:var(--text-secondary)">${escapeHtml(t("no_data"))}</span>`;
            return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid var(--border)">
                <div><strong>${escapeHtml(label)}</strong>
                <div style="color:var(--text-secondary);font-size:12px">${escapeHtml(hint)}</div></div>
                <div>${ctrl}</div></div>`;
        };
        return `
        <h4 style="margin-bottom:8px">${escapeHtml(t("pool_props"))}</h4>
        ${propRow("autotrim", t("prop_autotrim"), t("prop_autotrim_hint"))}
        ${propRow("autoexpand", t("prop_autoexpand"), t("prop_autoexpand_hint"))}
        ${_poolTopologyHtml(status.topology)}
        <h4 style="margin:16px 0 8px">${escapeHtml(t("pool_status"))}</h4>
        <pre class="output">${escapeHtml(status.stdout || status.stderr || t("no_data"))}</pre>
        <h4 style="margin:16px 0 8px">${escapeHtml(t("io_stats"))}</h4>
        <pre class="output">${escapeHtml(iostat.stdout || iostat.stderr || t("no_data"))}</pre>
    `;
    });
    if (!rendered) return;      // discarded -- the controls below don't exist
    ["autotrim", "autoexpand"].forEach((key) => {
        const btn = document.getElementById(`poolprop-${key}`);
        if (!btn) return;
        btn.addEventListener("click", async () => {
            const cur = btn.getAttribute("data-cur");
            const next = cur === "on" ? "off" : "on";
            btn.setAttribute("disabled", "disabled");
            const r = await API.post("/api/pools/set-prop", { host: currentHost, pool, property: key, value: next });
            btn.removeAttribute("disabled");
            if (r.success) {
                btn.setAttribute("data-cur", next);
                btn.textContent = next;
                btn.className = "btn btn-sm " + (next === "on" ? "btn-success" : "");
                toast(t("pool_prop_set", key, next), "success");
            } else {
                toast(r.stderr || r.error || t("pool_prop_failed"), "error");
            }
        });
    });
}

// The once-through companion to the autotrim property: autotrim releases
// blocks as they are freed, this walks the whole pool -- which is what a pool
// that ran for years without it actually needs.
async function trimPool(pool) {
    if (!confirm(t("trim_confirm", pool))) return;
    const r = await API.post("/api/pools/trim", { host: currentHost, pool });
    toast(r.success ? t("trim_started") : (r.stderr || r.error || t("trim_failed")),
          r.success ? "success" : "error");
}

async function scrubPool(pool) {
    if (!confirm(t("scrub_confirm", pool))) return;
    const r = await API.post("/api/pools/scrub", { host: currentHost, pool });
    toast(r.success ? t("scrub_started") : (r.stderr || t("scrub_failed")), r.success ? "success" : "error");
}

async function showPoolHistory(pool) {
    // zpool history prints the pool's ENTIRE history and only then gets tailed,
    // so on a long-lived pool this legitimately takes a moment -- say so.
    await openModalAsync(`${t("history")}: ${pool}`, async () => {
        const r = await API.get(`/api/pools/history?host=${encodeURIComponent(currentHost)}` +
            `&pool=${encodeURIComponent(pool)}`);
        return `<pre class="output">${escapeHtml(r.stdout || r.stderr || t("no_data"))}</pre>`;
    }, t("history_slow_hint"));
}

async function checkPoolUpgrade(pool) {
    const r = await API.get(`/api/pools/check-upgrade?host=${currentHost}&pool=${pool}`);
    const btn = document.getElementById(`upgrade-btn-${pool}`);
    const badge = document.getElementById(`upgrade-badge-${pool}`);
    if (r.upgradable) {
        if (btn) {
            btn.className = "btn btn-sm btn-success";
            btn.removeAttribute("disabled");
            btn.style.opacity = "1";
            btn.title = t("upgrade_available");
        }
        if (badge) {
            badge.className = "badge badge-online";
            badge.style.display = "inline-block";
        }
    } else {
        if (btn) {
            btn.className = "btn btn-sm";
            btn.style.opacity = "0.4";
            btn.title = t("up_to_date");
        }
    }
}

async function upgradePool(pool) {
    if (!confirm(t("upgrade_confirm", pool))) return;
    const r = await API.post("/api/pools/upgrade", { host: currentHost, pool });
    if (r.success) {
        toast(t("pool_upgraded", pool), "success");
        openModal(`${t("upgrade")}: ${pool}`, `<pre class="output">${escapeHtml(r.stdout || t("rollback_completed"))}</pre>`);
    } else {
        toast(r.stderr || t("upgrade_failed"), "error");
        openModal(`${t("upgrade_failed")}: ${pool}`, `<pre class="output">${escapeHtml(r.stderr || r.stdout || t("error"))}</pre>`);
    }
    viewPools();
}

// -- Datasets --------------------------------------------------------------
async function viewDatasets() {
    if (!requireHost()) return;
    setContent(loading());
    const [datasets, asMap, asStatus] = await Promise.all([
        API.get(`/api/datasets?host=${currentHost}`),
        API.get(`/api/auto-snapshot/map?host=${currentHost}`),
        API.get(`/api/auto-snapshot/status?host=${currentHost}`),
    ]);
    // Cron mode: without --default-exclude, "not set" datasets ARE snapshotted.
    const asDefaultExclude = !!(asStatus && asStatus.default_exclude);

    const filesystems = datasets.filter(ds => ds.type === "filesystem");
    const volumes = datasets.filter(ds => ds.type === "volume");

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("zfs_datasets")),
        h("p", {}, t("datasets_on", currentHost)),
    ]));

    const headerActions = h("div", { style: "margin-bottom:16px" });
    headerActions.appendChild(h("button", { className: "btn btn-primary", onClick: showCreateDatasetForm }, t("create_dataset")));
    container.appendChild(headerActions);

    // --- Filesystems Section ---
    const fsCard = h("div", { className: "card" });
    fsCard.appendChild(h("div", { className: "card-header" }, `📁 ${t("filesystems") || "Filesystems"} (${filesystems.length})`));
    if (filesystems.length > 0) {
        const fsTable = h("table");
        fsTable.appendChild(h("thead", {}, h("tr", {}, [
            h("th", {}, t("name")), h("th", {}, t("used")),
            h("th", {}, t("avail")), h("th", {}, t("refer")), h("th", {}, t("compress")),
            h("th", {}, t("ratio")), h("th", {}, t("mountpoint") || "Mountpoint"),
            h("th", {}, t("as_col")), h("th", {}, t("actions")),
        ])));
        const fsTbody = h("tbody");
        for (const ds of filesystems) {
            const tr = h("tr");
            tr.appendChild(h("td", {}, h("strong", {}, ds.name)));
            tr.appendChild(h("td", {}, ds.used));
            tr.appendChild(h("td", {}, ds.avail));
            tr.appendChild(h("td", {}, ds.refer));
            tr.appendChild(h("td", {}, ds.compression));
            tr.appendChild(h("td", {}, ds.compressratio));
            tr.appendChild(h("td", { style: "font-size:12px;color:var(--text-secondary)" }, ds.mountpoint || "-"));
            tr.appendChild(_autoSnapCell(ds.name, asMap[ds.name], asDefaultExclude));
            const actTd = h("td");
            const bg = h("div", { className: "btn-group" });
            bg.appendChild(h("button", { className: "btn btn-sm", onClick: () => showDatasetProps(ds.name) }, t("properties")));
            bg.appendChild(h("button", { className: "btn btn-sm", onClick: () => createSnapshotForDs(ds.name) }, t("snapshot")));
            actTd.appendChild(bg);
            tr.appendChild(actTd);
            fsTbody.appendChild(tr);
        }
        fsTable.appendChild(fsTbody);
        fsCard.appendChild(fsTable);
    } else {
        fsCard.appendChild(h("div", { className: "card-body", style: "color:var(--text-secondary)" }, t("no_filesystems") || "No filesystems found"));
    }
    container.appendChild(fsCard);

    // --- VM Volumes Section ---
    const volCard = h("div", { className: "card", style: "margin-top:24px" });
    volCard.appendChild(h("div", { className: "card-header" }, `💾 ${t("vm_volumes") || "VM Volumes"} (${volumes.length})`));
    if (volumes.length > 0) {
        const volTable = h("table");
        volTable.appendChild(h("thead", {}, h("tr", {}, [
            h("th", {}, t("name")), h("th", {}, t("used")),
            h("th", {}, t("avail")), h("th", {}, t("refer")), h("th", {}, t("compress")),
            h("th", {}, t("ratio")), h("th", {}, t("as_col")), h("th", {}, t("actions")),
        ])));
        const volTbody = h("tbody");
        for (const ds of volumes) {
            const tr = h("tr");
            tr.appendChild(h("td", {}, h("strong", {}, ds.name)));
            tr.appendChild(h("td", {}, ds.used));
            tr.appendChild(h("td", {}, ds.avail));
            tr.appendChild(h("td", {}, ds.refer));
            tr.appendChild(h("td", {}, ds.compression));
            tr.appendChild(h("td", {}, ds.compressratio));
            tr.appendChild(_autoSnapCell(ds.name, asMap[ds.name], asDefaultExclude));
            const actTd = h("td");
            const bg = h("div", { className: "btn-group" });
            bg.appendChild(h("button", { className: "btn btn-sm", onClick: () => showDatasetProps(ds.name) }, t("properties")));
            bg.appendChild(h("button", { className: "btn btn-sm", onClick: () => createSnapshotForDs(ds.name) }, t("snapshot")));
            actTd.appendChild(bg);
            tr.appendChild(actTd);
            volTbody.appendChild(tr);
        }
        volTable.appendChild(volTbody);
        volCard.appendChild(volTable);
    } else {
        volCard.appendChild(h("div", { className: "card-body", style: "color:var(--text-secondary)" }, t("no_volumes") || "No volumes found"));
    }
    container.appendChild(volCard);

    setContent(container);
}

async function showDatasetProps(ds) {
    await openModalAsync(`${t("properties")}: ${ds}`, async () => {
        const r = await API.get(`/api/datasets/properties?host=${encodeURIComponent(currentHost)}` +
            `&dataset=${encodeURIComponent(ds)}`);
        return `<pre class="output">${escapeHtml(r.stdout || r.stderr || t("no_data"))}</pre>`;
    });
}

// Per-dataset com.sun:auto-snapshot control. Distinguishes local overrides
// from inherited values: for an inherited value only the meaningful override
// (the opposite) is offered (no no-op same-value button), guarded by a
// confirm because it breaks inheritance; a local value can be toggled or
// reset to inherit.
function _autoSnapCell(name, info, defaultExclude) {
    info = info || { value: "-", source: "-" };
    const val = info.value;                 // "true" | "false" | "-"
    const src = info.source || "-";         // "local" | "inherited from X" | "-"
    const isLocal = src === "local" || src === "received";
    const isInherited = src.indexOf("inherited") === 0 || src === "default";
    const isSet = val === "true" || val === "false";
    // Effective behavior: explicit value if set, else the cron default
    // (opt-out mode = snapshotted; --default-exclude = not).
    const effOn = isSet ? (val === "true") : !defaultExclude;

    const td = h("td", { style: "white-space:nowrap" });
    const chip = h("span", { className: "badge " + (effOn ? "badge-success" : "badge-danger") },
        effOn ? t("as_on") : t("as_off"));
    const head = h("div", { style: "display:flex;align-items:center;gap:4px" }, [chip]);
    const marker = (txt, title) => h("span",
        { style: "font-size:10px;color:var(--text-secondary)", title: title || "" }, txt);
    if (!isSet) head.appendChild(marker(t("as_default"), t("as_default_hint")));
    else if (isInherited) head.appendChild(marker(t("as_inherited")));
    else if (isLocal) head.appendChild(marker(t("as_local")));
    td.appendChild(head);

    const bg = h("div", { className: "btn-group", style: "margin-top:4px" });
    const mk = (label, cls, fn) => h("button", { className: "btn btn-sm " + cls, onClick: fn }, label);
    if (isSet && isLocal) {
        // local override -> toggle to the opposite + reset to inherit
        if (val === "true") bg.appendChild(mk(t("as_set_off"), "btn-danger", () => setAutoSnap(name, "false")));
        else bg.appendChild(mk(t("as_set_on"), "btn-success", () => setAutoSnap(name, "true")));
        bg.appendChild(mk(t("as_inherit"), "", () => setAutoSnap(name, "inherit")));
    } else if (isSet && isInherited && val === "true") {
        bg.appendChild(mk(t("as_override_off"), "btn-danger",
            () => setAutoSnap(name, "false", t("as_confirm_override", name, "true", "false"))));
    } else if (isSet && isInherited && val === "false") {
        bg.appendChild(mk(t("as_override_on"), "btn-success",
            () => setAutoSnap(name, "true", t("as_confirm_override", name, "false", "true"))));
    } else {
        // not set -> only offer the action that actually changes behavior
        if (effOn) bg.appendChild(mk(t("as_set_off"), "btn-danger", () => setAutoSnap(name, "false")));
        else bg.appendChild(mk(t("as_set_on"), "btn-success", () => setAutoSnap(name, "true")));
    }
    td.appendChild(bg);
    return td;
}

async function setAutoSnap(ds, value, confirmMsg) {
    if (confirmMsg && !confirm(confirmMsg)) return;
    const r = await API.post("/api/auto-snapshot/set", { host: currentHost, dataset: ds, value });
    toast(r.success ? t("as_saved", ds) : (r.stderr || r.error || t("failed")),
          r.success ? "success" : "error");
    viewDatasets();
}

function showCreateDatasetForm() {
    openModal(t("create_dataset"), `
        <div class="form-group"><label>${escapeHtml(t("dataset_name"))}</label><input class="form-control" id="new-ds-name" placeholder="rpool/data/new-dataset"></div>
        <div class="form-group"><label>${escapeHtml(t("compression_optional"))}</label><input class="form-control" id="new-ds-compress" placeholder="lz4"></div>
        <div class="form-group"><label>${escapeHtml(t("as_col"))} (com.sun:auto-snapshot)</label>
            <select class="form-control" id="new-ds-autosnap">
                <option value="">${escapeHtml(t("as_inherit_opt"))}</option>
                <option value="true">${escapeHtml(t("as_on"))}</option>
                <option value="false">${escapeHtml(t("as_off"))}</option>
            </select></div>
    `, async () => {
        const name = document.getElementById("new-ds-name").value.trim();
        if (!name) { toast(t("name_required"), "error"); return; }
        const compress = document.getElementById("new-ds-compress").value.trim();
        const autosnap = document.getElementById("new-ds-autosnap").value;
        const opts = {};
        if (compress) opts.compression = compress;
        if (autosnap) opts["com.sun:auto-snapshot"] = autosnap;
        const r = await API.post("/api/datasets/create", {
            host: currentHost, name, options: Object.keys(opts).length ? opts : null,
        });
        toast(r.success ? t("dataset_created") : (r.stderr || t("failed")), r.success ? "success" : "error");
        closeModal();
        viewDatasets();
    });
}

async function destroyDataset(name) {
    if (!confirm(`DESTROY dataset ${name}?`)) return;
    if (!confirm(`Are you REALLY sure?`)) return;
    const r = await API.post("/api/datasets/destroy", { host: currentHost, name, recursive: false });
    toast(r.success ? "Dataset destroyed" : (r.stderr || t("failed")), r.success ? "success" : "error");
    viewDatasets();
}

async function createSnapshotForDs(ds) {
    const snapName = prompt(t("snapshot_name"), `manual-${Math.floor(Date.now() / 1000)}`);
    if (!snapName) return;
    const r = await API.post("/api/snapshots/create", { host: currentHost, dataset: ds, name: snapName });
    toast(r.success ? t("snapshot_created") : (r.stderr || t("failed")), r.success ? "success" : "error");
}

// -- Snapshots -------------------------------------------------------------
let _allSnapshots = [];

async function viewSnapshots() {
    if (!requireHost()) return;
    setContent(loading());
    _allSnapshots = await API.get(`/api/snapshots?host=${currentHost}`);

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("zfs_snapshots")),
        h("p", {}, t("snapshots_on", currentHost)),
    ]));

    // Stats
    const statsGrid = h("div", { className: "grid grid-3", style: "margin-bottom:16px" });
    statsGrid.appendChild(makeStatCard(t("total_snapshots"), _allSnapshots.length, ""));
    const datasets = [...new Set(_allSnapshots.map(s => s.dataset))];
    statsGrid.appendChild(makeStatCard(t("datasets"), datasets.length, ""));
    const autoSnaps = _allSnapshots.filter(s => isAutoSnapshotName(s.snapshot));
    statsGrid.appendChild(makeStatCard(t("auto_snapshots"), autoSnaps.length, ""));
    container.appendChild(statsGrid);

    // Filter + Search + View toggle
    const filterCard = h("div", { className: "card" });
    const filterBody = h("div", { className: "card-body" });
    const filterRow = h("div", { className: "form-row" });
    // Dataset filter
    const dsGroup = h("div", { className: "form-group" });
    dsGroup.appendChild(h("label", {}, t("filter_by_dataset")));
    const sel = h("select", { className: "form-control", id: "snap-filter-ds" });
    sel.appendChild(h("option", { value: "" }, t("all_datasets")));
    datasets.forEach(d => sel.appendChild(h("option", { value: d }, d)));
    sel.addEventListener("change", applySnapshotFilter);
    dsGroup.appendChild(sel);
    filterRow.appendChild(dsGroup);
    // Search
    const searchGroup = h("div", { className: "form-group" });
    searchGroup.appendChild(h("label", {}, t("search")));
    const searchInput = h("input", {
        className: "form-control",
        id: "snap-search",
        placeholder: t("search_snapshot"),
        type: "text",
    });
    searchInput.addEventListener("input", applySnapshotFilter);
    searchGroup.appendChild(searchInput);
    filterRow.appendChild(searchGroup);
    // View toggle
    const viewGroup = h("div", { className: "form-group" });
    viewGroup.appendChild(h("label", {}, t("view")));
    const viewSel = h("select", { className: "form-control", id: "snap-view-mode" });
    viewSel.appendChild(h("option", { value: "table" }, t("table")));
    viewSel.appendChild(h("option", { value: "timeline" }, t("timeline")));
    viewSel.addEventListener("change", applySnapshotFilter);
    viewGroup.appendChild(viewSel);
    filterRow.appendChild(viewGroup);
    filterBody.appendChild(filterRow);
    filterCard.appendChild(filterBody);
    container.appendChild(filterCard);

    // Timeline container
    container.appendChild(h("div", { id: "snap-timeline-container" }));
    // Table container
    container.appendChild(h("div", { className: "card", id: "snap-table-card" }));

    setContent(container);
    applySnapshotFilter();
}

function applySnapshotFilter() {
    const ds = document.getElementById("snap-filter-ds").value;
    const search = (document.getElementById("snap-search")?.value || "").toLowerCase().trim();
    const mode = document.getElementById("snap-view-mode").value;
    let filtered = ds ? _allSnapshots.filter(s => s.dataset === ds) : _allSnapshots;
    if (search) {
        filtered = filtered.filter(s =>
            s.snapshot.toLowerCase().includes(search) ||
            s.dataset.toLowerCase().includes(search) ||
            s.creation.toLowerCase().includes(search)
        );
    }

    const tlContainer = document.getElementById("snap-timeline-container");
    const tableCard = document.getElementById("snap-table-card");

    if (mode === "timeline") {
        tlContainer.style.display = "block";
        tableCard.style.display = "none";
        renderTimeline(filtered);
    } else {
        tlContainer.style.display = "none";
        tableCard.style.display = "block";
        renderSnapshotTable(filtered, ds);
    }
}

// -- Timeline --------------------------------------------------------------
function renderTimeline(snapshots) {
    const container = document.getElementById("snap-timeline-container");
    container.innerHTML = "";

    if (snapshots.length === 0) {
        container.innerHTML = `<div class="card"><div class="empty-state">${escapeHtml(t("no_snapshots"))}</div></div>`;
        return;
    }

    const grouped = {};
    for (const snap of snapshots) {
        if (!grouped[snap.dataset]) grouped[snap.dataset] = [];
        grouped[snap.dataset].push(snap);
    }

    for (const [dataset, snaps] of Object.entries(grouped)) {
        const card = h("div", { className: "card", style: "margin-bottom:16px" });
        const isVolume = snaps[0]?.ds_type === "volume";
        const typeBadge = h("span", {
            className: `badge ${isVolume ? "badge-stopped" : "badge-online"}`,
            style: "margin-left:8px;font-size:10px",
        }, isVolume ? "zvol" : "fs");
        const headerLeft = h("span", { style: "display:flex;align-items:center;gap:6px" }, [
            document.createTextNode(dataset),
            typeBadge,
        ]);
        card.appendChild(h("div", { className: "card-header" }, [
            headerLeft,
            h("span", { style: "font-size:12px;color:var(--text-secondary)" }, t("snapshots_count", snaps.length)),
        ]));

        const body = h("div", { className: "card-body", style: "padding:16px 16px 8px" });
        const timeline = h("div", { className: "snapshot-timeline" });

        for (let i = 0; i < snaps.length; i++) {
            const snap = snaps[i];
            const isAuto = isAutoSnapshotName(snap.snapshot);
            const isFirst = i === 0;

            const node = h("div", { className: `tl-node ${isFirst ? "tl-node-latest" : ""} ${isAuto ? "tl-node-auto" : "tl-node-manual"}` });
            node.appendChild(h("div", { className: `tl-dot ${isFirst ? "tl-dot-latest" : isAuto ? "tl-dot-auto" : "tl-dot-manual"}` }));

            const content = h("div", { className: "tl-content" });
            const topRow = h("div", { className: "tl-top-row" });
            topRow.appendChild(h("strong", { className: "tl-snap-name" }, snap.snapshot));
            topRow.appendChild(h("span", { className: "tl-date" }, snap.creation));
            content.appendChild(topRow);

            const metaRow = h("div", { className: "tl-meta" });
            metaRow.appendChild(h("span", { title: t("snap_frees_hint") },
                `${t("snap_frees")}: ${snap.used}`));
            metaRow.appendChild(h("span", {}, `${t("refer")}: ${snap.refer}`));
            if (isAuto) metaRow.appendChild(h("span", { className: "badge badge-stopped", style: "font-size:9px" }, "auto"));
            const held = heldByBadge(snap);
            if (held) metaRow.appendChild(held);
            content.appendChild(metaRow);

            const actions = h("div", { className: "tl-actions" });
            actions.appendChild(h("button", { className: "btn btn-sm btn-warning", onClick: () => rollbackSnap(snap) }, t("rollback")));
            actions.appendChild(h("button", { className: "btn btn-sm", onClick: () => cloneSnap(snap) }, t("clone")));
            actions.appendChild(h("button", { className: "btn btn-sm", onClick: () => diffSnap(snap) }, t("diff")));
            if (!isAuto) {
                actions.appendChild(h("button", { className: "btn btn-sm btn-danger", onClick: () => destroySnap(snap) }, t("delete_btn")));
            }
            content.appendChild(actions);

            node.appendChild(content);
            timeline.appendChild(node);
        }

        body.appendChild(timeline);
        card.appendChild(body);
        container.appendChild(card);
    }
}

// -- Snapshot Table --------------------------------------------------------
function renderSnapshotTable(snapshots, datasetFilter) {
    const tableCard = document.getElementById("snap-table-card");
    tableCard.innerHTML = "";
    tableCard.appendChild(h("div", { className: "card-header" }, `${t("snapshots_count", snapshots.length)}`));

    if (snapshots.length === 0) {
        tableCard.appendChild(h("div", { className: "empty-state" }, t("no_snapshots")));
        return;
    }

    // How much the snapshots actually occupy. Deliberately NOT the sum of the
    // "used" column: that value is what destroying that ONE snapshot would
    // free, so blocks held by several snapshots count in none of them and the
    // sum can read 0 while the snapshots hold hundreds of gigabytes.
    // usedbysnapshots is the honest number.
    const spaceLine = h("div", {
        id: "snap-space-line",
        style: "padding:8px 16px;font-size:12px;color:var(--text-secondary);border-bottom:1px solid var(--border)",
    }, t("loading"));
    tableCard.appendChild(spaceLine);
    // Follows the dataset filter: asking about one dataset should not be
    // answered with the whole host's total. `-r <dataset>` on the server side
    // includes its children, which is what you want when a parent is picked.
    let spaceUrl = "/api/snapshots/space?host=" + encodeURIComponent(currentHost);
    if (datasetFilter) spaceUrl += "&dataset=" + encodeURIComponent(datasetFilter);
    API.get(spaceUrl).then(r => {
        if (!r || r.success === false) { spaceLine.textContent = ""; return; }
        spaceLine.innerHTML = "";
        spaceLine.appendChild(h("strong", {}, t("snap_space_total") + ": " + formatBytes(r.total || 0)));
        if (datasetFilter) {
            // One dataset -- the per-pool breakdown would just repeat the total.
            spaceLine.appendChild(h("span", { style: "font-family:monospace" }, "  ·  " + datasetFilter));
        } else {
            const pools = Object.entries(r.by_pool || {}).sort((a, b) => b[1] - a[1]);
            if (pools.length) {
                spaceLine.appendChild(h("span", {}, "  ·  " +
                    pools.map(([p, b]) => `${p}: ${formatBytes(b)}`).join("  ·  ")));
            }
        }
        spaceLine.appendChild(h("div", { style: "font-size:11px;margin-top:2px" }, t("snap_space_hint")));
    }).catch(() => { spaceLine.textContent = ""; });

    const table = h("table");
    table.appendChild(h("thead", {}, h("tr", {}, [
        h("th", {}, t("dataset_label")), h("th", {}, t("snapshot")), h("th", {}, t("type")),
        h("th", { title: t("snap_frees_hint") }, t("snap_frees")),
        h("th", {}, t("refer")), h("th", {}, t("created")), h("th", {}, t("actions")),
    ])));
    const tbody = h("tbody");
    for (const snap of snapshots) {
        const isVolume = snap.ds_type === "volume";
        const tr = h("tr");
        tr.appendChild(h("td", { style: "font-size:12px" }, snap.dataset));
        tr.appendChild(h("td", {}, [h("strong", {}, snap.snapshot), heldByBadge(snap)]));
        const typeTd = h("td");
        typeTd.appendChild(h("span", {
            className: `badge ${isVolume ? "badge-stopped" : "badge-online"}`,
        }, isVolume ? "zvol" : "filesystem"));
        tr.appendChild(typeTd);
        tr.appendChild(h("td", {}, snap.used));
        tr.appendChild(h("td", {}, snap.refer));
        tr.appendChild(h("td", { style: "font-size:12px" }, snap.creation));
        const actTd = h("td");
        const bg = h("div", { className: "btn-group" });
        bg.appendChild(h("button", { className: "btn btn-sm btn-warning", onClick: () => rollbackSnap(snap) }, t("rollback")));
        bg.appendChild(h("button", { className: "btn btn-sm", onClick: () => cloneSnap(snap) }, t("clone")));
        bg.appendChild(h("button", { className: "btn btn-sm", onClick: () => diffSnap(snap) }, t("diff")));
        const isAutoSnap = isAutoSnapshotName(snap.snapshot);
        if (!isAutoSnap) {
            bg.appendChild(h("button", { className: "btn btn-sm btn-danger", onClick: () => destroySnap(snap) }, t("delete_btn")));
        }
        actTd.appendChild(bg);
        tr.appendChild(actTd);
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableCard.appendChild(table);
}

// -- Snapshot Actions ------------------------------------------------------
function _detectGuest(snap) {
    const m = snap.dataset.match(/\/(vm|subvol)-(\d+)-disk-/);
    if (m) return { vmid: m[2], vm_type: m[1] === "subvol" ? "lxc" : "qemu" };
    return null;
}

async function rollbackSnap(snap) {
    const guest = _detectGuest(snap);
    let msg = t("rollback_confirm", snap.full_name);
    if (guest) {
        const guestType = guest.vm_type === "qemu" ? "VM" : "LXC";
        msg += t("rollback_guest_hint", guestType, guest.vmid);
    }
    if (!confirm(msg)) return;
    const destroyRecent = confirm(t("destroy_recent_confirm"));

    const payload = {
        host: currentHost, snapshot: snap.full_name,
        force: true, destroy_recent: destroyRecent,
    };
    if (guest) {
        payload.stop_guest = true;
        payload.vmid = guest.vmid;
        payload.vm_type = guest.vm_type;
    }

    toast(t("performing_rollback"), "info");
    const r = await API.post("/api/snapshots/rollback", payload);
    if (r.success) {
        let resultMsg = t("rollback_completed");
        if (r.guest_actions?.stopped) resultMsg += t("guest_stopped");
        if (r.guest_actions?.started) resultMsg += t("guest_restarted");
        else if (r.guest_actions?.stopped) resultMsg += t("guest_restart_failed");
        toast(resultMsg, "success");
    } else {
        toast(r.stderr || t("rollback_failed"), "error");
    }
    viewSnapshots();
}

async function cloneSnap(snap) {
    const defaultCloneName = snap.dataset.split("/").pop() + "_" + snap.snapshot + "_CLONE";
    openModal(t("clone_snapshot"), `<div class="loading-placeholder"><span class="spinner"></span> ${t("loading_targets")}</div>`);
    const targets = await API.get(`/api/snapshots/clone-targets?host=${currentHost}`);
    const body = document.getElementById("modal-body");
    const footer = document.getElementById("modal-footer");
    if (!body) return;

    const pools = targets.pools || [];
    const datasets = targets.datasets || [];
    const snapPool = snap.full_name.split("/")[0];

    let optionsHtml = pools.map(p => `<option value="${escapeHtml(p)}"${p === snapPool ? " selected" : ""}>${escapeHtml(p)}</option>`).join("");
    datasets.forEach(ds => {
        optionsHtml += `<option value="${escapeHtml(ds)}">${escapeHtml(ds)}</option>`;
    });

    body.innerHTML = `
        <div class="form-group">
            <label>${escapeHtml(t("source_snapshot"))}</label>
            <div style="font-family:monospace;font-size:13px;padding:8px 12px;background:var(--bg-primary);border:1px solid var(--border);border-radius:6px;">${escapeHtml(snap.full_name)}</div>
        </div>
        <div class="form-group">
            <label>${escapeHtml(t("target_datastore"))}</label>
            <select class="form-control" id="clone-target-ds">${optionsHtml}</select>
        </div>
        <div class="form-group">
            <label>${escapeHtml(t("clone_name"))}</label>
            <input class="form-control" id="clone-name" value="${escapeHtml(defaultCloneName)}">
            <div style="font-size:11px;color:var(--text-secondary);margin-top:4px;">${escapeHtml(t("full_path"))} <span id="clone-full-path">${escapeHtml(snapPool + "/" + defaultCloneName)}</span></div>
        </div>
    `;

    const updatePath = () => {
        const target = document.getElementById("clone-target-ds").value;
        const name = document.getElementById("clone-name").value;
        const pathEl = document.getElementById("clone-full-path");
        if (pathEl) pathEl.textContent = target + "/" + name;
    };
    document.getElementById("clone-target-ds").addEventListener("change", updatePath);
    document.getElementById("clone-name").addEventListener("input", updatePath);

    footer.innerHTML = "";
    const cancelBtn = h("button", { className: "btn", onClick: () => closeModal() }, t("cancel"));
    const cloneBtn = h("button", { className: "btn btn-primary", onClick: async () => {
        const target = document.getElementById("clone-target-ds").value;
        const name = document.getElementById("clone-name").value.trim();
        if (!name) { toast(t("clone_name_required"), "error"); return; }
        const fullClone = target + "/" + name;
        cloneBtn.disabled = true;
        cloneBtn.textContent = t("cloning");
        const r = await API.post("/api/snapshots/clone", { host: currentHost, snapshot: snap.full_name, clone_name: fullClone });
        if (r.success) {
            toast(t("clone_created", fullClone), "success");
            closeModal();
            viewSnapshots();
        } else {
            toast(r.stderr || t("clone_failed"), "error");
            cloneBtn.disabled = false;
            cloneBtn.textContent = t("clone");
        }
    }}, t("clone"));
    footer.appendChild(cancelBtn);
    footer.appendChild(cloneBtn);
}

// Compare A against B. B defaults to the live filesystem (what this used to do
// unconditionally); any other snapshot OF THE SAME DATASET can be picked
// instead -- zfs diff cannot compare across datasets. The order is sorted out
// server-side, so picking an older B still works.
async function diffSnap(snap) {
    openModal(`${t("diff")}: ${snap.snapshot}`, "");
    const body = document.getElementById("modal-body");
    if (!body) return;

    const others = _allSnapshots
        .filter(s => s.dataset === snap.dataset && s.full_name !== snap.full_name);
    const bSel = h("select", { className: "form-input", style: "max-width:340px" },
        [h("option", { value: "" }, t("diff_b_live"))].concat(
            others.map(s => h("option", { value: s.full_name },
                `${s.snapshot}  (${s.creation})`))));
    const runBtn = h("button", { className: "btn btn-primary btn-sm", style: "margin-left:8px" }, t("diff_compare"));
    const out = h("div", { style: "margin-top:12px" });

    const picker = h("div", { style: "display:flex;align-items:flex-end;flex-wrap:wrap;gap:6px" }, [
        h("div", {}, [
            h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" },
                `A: ${snap.snapshot}  →  B`),
            bSel,
        ]),
        runBtn,
    ]);
    body.appendChild(picker);
    body.appendChild(h("div", { className: "muted", style: "font-size:11px;margin-top:4px" }, t("diff_hint")));
    body.appendChild(out);

    const run = async () => {
        runBtn.disabled = true;
        out.innerHTML = `<div class="loading-placeholder"><span class="spinner"></span> ${escapeHtml(t("loading_diff"))}</div>`;
        try {
            let url = `/api/snapshots/diff?host=${encodeURIComponent(currentHost)}` +
                `&snapshot1=${encodeURIComponent(snap.full_name)}`;
            if (bSel.value) url += `&snapshot2=${encodeURIComponent(bSel.value)}`;
            const r = await API.get(url);
            out.innerHTML = "";
            if (r.success) {
                if (r.swapped) {
                    out.appendChild(h("div", { className: "muted", style: "font-size:11px;margin-bottom:6px" },
                        t("diff_swapped").replace("{a}", (r.from || "").split("@")[1] || "")
                            .replace("{b}", (r.to || "").split("@")[1] || "")));
                }
                out.innerHTML += `<pre class="output">${escapeHtml(r.stdout || t("no_changes"))}</pre>`;
            } else {
                out.innerHTML = `<div style="color:var(--danger);margin-bottom:12px;font-weight:600">${escapeHtml(t("diff_failed"))}</div><pre class="output">${escapeHtml(r.stderr || t("error"))}</pre>`;
            }
        } catch (e) {
            out.innerHTML = `<div style="color:var(--danger)">${escapeHtml(e.message || t("error"))}</div>`;
        } finally { runBtn.disabled = false; }
    };
    runBtn.onclick = run;
    bSel.onchange = run;
    run();      // start with the live filesystem, as before
}

async function destroySnap(snap) {
    if (!confirm(t("delete_snap_confirm", snap.full_name))) return;
    const r = await API.post("/api/snapshots/destroy", { host: currentHost, snapshot: snap.full_name });
    toast(r.success ? t("snapshot_deleted") : (r.stderr || t("delete_failed")), r.success ? "success" : "error");
    viewSnapshots();
}

// Editable zfs-auto-snapshot retention table. Loads per-level keep/enabled
// from /api/auto-snapshot/retention and writes changed rows back.
async function renderRetentionEditor(mount) {
    let data;
    try {
        data = await API.get("/api/auto-snapshot/retention?host=" + encodeURIComponent(currentHost));
    } catch (e) {
        mount.innerHTML = "";
        mount.appendChild(h("p", { className: "muted" }, e.message || "Failed to load retention"));
        return;
    }
    const levels = data.levels || [];
    if (!data.installed) {
        mount.innerHTML = "";
        mount.appendChild(h("p", { style: "color:var(--text-secondary)" }, t("retention_not_installed")));
        const installBtn = h("button", { className: "btn btn-primary btn-sm" }, t("autosnap_install_btn"));
        const status = h("span", { style: "margin-left:10px;font-size:12px;color:var(--text-secondary)" });
        installBtn.onclick = async () => {
            if (!confirm(t("autosnap_install_confirm"))) return;
            installBtn.disabled = true;
            status.textContent = t("autosnap_installing");
            try {
                const r = await API.post("/api/auto-snapshot/install?host=" + encodeURIComponent(currentHost), {});
                if (r.success) {
                    toast(r.already ? t("autosnap_install_already") : t("autosnap_install_ok"), "success");
                    renderRetentionEditor(mount);   // reload -> now shows the table
                } else {
                    installBtn.disabled = false;
                    status.textContent = "";
                    toast(t("autosnap_install_failed") + " " + ((r.stderr || "").trim().slice(0, 200)), "error");
                }
            } catch (e) {
                installBtn.disabled = false;
                status.textContent = "";
                toast(t("autosnap_install_failed") + " " + (e.message || ""), "error");
            }
        };
        mount.appendChild(h("div", { style: "margin-top:10px" }, [installBtn, status]));
        return;
    }

    const rows = {};
    const table = h("table", { className: "data-table", style: "margin:0;width:100%" });
    table.appendChild(h("thead", {}, h("tr", {}, [
        h("th", {}, t("retention_level")),
        h("th", {}, t("retention_interval")),
        h("th", { style: "width:120px" }, t("retention_keep")),
        h("th", { style: "width:90px;text-align:center" }, t("retention_enabled")),
    ])));
    const tb = h("tbody");
    levels.forEach(lv => {
        if (!lv.installed) {
            tb.appendChild(h("tr", { style: "opacity:0.5" }, [
                h("td", { style: "font-weight:600" }, lv.label),
                h("td", { style: "color:var(--text-secondary)" }, lv.interval),
                h("td", { style: "font-size:12px;color:var(--text-secondary)" }, t("retention_level_missing")),
                h("td", {}, ""),
            ]));
            return;
        }
        const keepInput = h("input", { type: "number", min: "0", max: "100000",
            className: "form-input", style: "max-width:100px",
            value: String(lv.keep != null ? lv.keep : "") });
        const enabledCb = h("input", { type: "checkbox" });
        enabledCb.checked = !!lv.enabled;
        rows[lv.label] = { keepInput, enabledCb, orig: { keep: lv.keep, enabled: lv.enabled } };
        tb.appendChild(h("tr", {}, [
            h("td", { style: "font-weight:600" }, lv.label),
            h("td", { style: "color:var(--text-secondary)" }, lv.interval),
            h("td", {}, keepInput),
            h("td", { style: "text-align:center" }, enabledCb),
        ]));
    });
    table.appendChild(tb);

    mount.innerHTML = "";
    mount.appendChild(table);
    mount.appendChild(h("p", { style: "font-size:11px;color:var(--text-secondary);margin-top:8px" }, t("retention_edit_hint")));
    const btnRow = h("div", { style: "margin-top:10px;display:flex;gap:8px;align-items:center" });
    const saveBtn = h("button", { className: "btn btn-primary" }, t("save"));
    const statusEl = h("span", { style: "font-size:12px;color:var(--text-secondary)" });
    btnRow.appendChild(saveBtn);
    btnRow.appendChild(statusEl);
    mount.appendChild(btnRow);

    saveBtn.onclick = async () => {
        const changes = [];
        for (const label of Object.keys(rows)) {
            const r = rows[label];
            const keep = parseInt(r.keepInput.value, 10);
            if (isNaN(keep) || keep < 0) {
                toast(t("retention_keep_invalid").replace("{level}", label), "error");
                return;
            }
            const enabled = r.enabledCb.checked;
            if (keep !== r.orig.keep || enabled !== r.orig.enabled) {
                changes.push({ label, keep, enabled });
            }
        }
        if (!changes.length) { toast(t("retention_no_changes"), "info"); return; }
        if (!confirm(t("retention_confirm"))) return;
        saveBtn.disabled = true;
        statusEl.textContent = t("saving") || "…";
        try {
            const r = await API.post("/api/auto-snapshot/retention?host=" + encodeURIComponent(currentHost), { changes });
            if (r.success) {
                toast(t("retention_saved"), "success");
                renderRetentionEditor(mount);
            } else {
                const failed = (r.results || []).filter(x => !x.success)
                    .map(x => x.label + ": " + (x.error || x.stderr || "?"));
                toast(t("retention_save_partial") + " " + failed.join("; "), "error");
                statusEl.textContent = "";
                saveBtn.disabled = false;
            }
        } catch (e) {
            toast(e.message, "error");
            statusEl.textContent = "";
            saveBtn.disabled = false;
        }
    };
}


// -- Snapshot Check -------------------------------------------------------
async function renderSnapshotTagSelector(mount) {
    let data;
    try {
        data = await API.get(`/api/snapshot-tags?host=${currentHost}`);
    } catch (e) {
        data = null;
    }
    mount.innerHTML = "";
    const tags = (data && data.tags) || [];
    if (!tags.length) {
        mount.appendChild(h("p", { style: "color:var(--text-secondary)" }, t("no_data")));
        return;
    }
    mount.appendChild(h("p", {
        style: "color:var(--text-secondary);font-size:13px;margin-bottom:10px"
    }, t("snap_tags_hint")));

    const row = h("div", { style: "display:flex;flex-wrap:wrap;gap:10px 18px;margin-bottom:12px" });
    const boxes = [];
    for (const entry of tags) {
        const cb = h("input", { type: "checkbox" });
        cb.checked = !!entry.selected;
        boxes.push([entry.tag, cb]);
        const label = h("label", { style: "display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px" }, [
            cb,
            h("span", { style: "font-family:monospace" }, entry.tag),
            h("span", { className: "badge badge-stopped", title: t("snap_tags_count") }, String(entry.count)),
        ]);
        row.appendChild(label);
    }
    mount.appendChild(row);

    const saveBtn = h("button", { className: "btn btn-primary btn-sm" }, t("save"));
    saveBtn.addEventListener("click", async () => {
        const selected = boxes.filter(([, cb]) => cb.checked).map(([tag]) => tag);
        saveBtn.setAttribute("disabled", "disabled");
        const r = await API.post("/api/snapshot-tags", { host: currentHost, tags: selected });
        saveBtn.removeAttribute("disabled");
        if (r && r.success) {
            toast(t("snap_tags_saved"), "success");
            viewSnapshotCheck();   // re-run the analysis with the new selection
        } else {
            toast((r && r.error) || t("snap_tags_save_failed"), "error");
        }
    });
    mount.appendChild(saveBtn);
    if (data.custom_selection) {
        // The way back: an empty selection no longer means "defaults", it
        // means "off", so the defaults need their own button.
        const resetBtn = h("button", { className: "btn btn-sm", style: "margin-left:8px" }, t("snap_tags_reset"));
        resetBtn.addEventListener("click", async () => {
            const r = await API.post("/api/snapshot-tags", { host: currentHost, reset: true });
            if (r && r.success) { toast(t("snap_tags_saved"), "success"); viewSnapshotCheck(); }
            else toast((r && r.error) || t("snap_tags_save_failed"), "error");
        });
        mount.appendChild(resetBtn);
        mount.appendChild(h("span", {
            style: "margin-left:10px;font-size:12px;color:" + (data.disabled ? "var(--warning,#d29922)" : "var(--text-secondary)")
        }, data.disabled ? t("snap_tags_off") : t("snap_tags_custom_active")));
    }
}

async function viewSnapshotCheck() {
    if (!requireHost()) return;
    setContent(loading());

    const data = await API.get(`/api/health/snapshot-check?host=${currentHost}`);
    const container = h("div");

    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("snapshot_check_title") || "Snapshot Check"),
        h("p", {}, `${currentHost} — ${data.datasets_analyzed || 0} Datasets`),
    ]));

    // Retention Policy — editable (keep value + enabled per level)
    const policyCard = h("div", { className: "card" });
    policyCard.appendChild(h("div", { className: "card-header" }, t("retention_policy") || "Retention Policy (Cron)"));
    const policyBody = h("div", { className: "card-body" }, loading());
    policyCard.appendChild(policyBody);
    container.appendChild(policyCard);
    // Load + render the editable retention table asynchronously so the rest
    // of the Snapshot Check view paints immediately.
    renderRetentionEditor(policyBody);

    // Snapshot tags — which naming tags count as auto-labels for this check
    // (users with several replications have several tags). Async like above.
    const tagsCard = h("div", { className: "card", style: "margin-top:16px" });
    tagsCard.appendChild(h("div", { className: "card-header" }, t("snap_tags_title")));
    const tagsBody = h("div", { className: "card-body" }, loading());
    tagsCard.appendChild(tagsBody);
    container.appendChild(tagsCard);
    renderSnapshotTagSelector(tagsBody);

    // Per-Label Status, in the same order as the retention table above
    // (frequent -> monthly); unknown labels follow alphabetically.
    const LABEL_ORDER = ["frequent", "hourly", "daily", "weekly", "monthly"];
    const labels = data.per_label || {};
    const orderedLabels = Object.entries(labels).sort((a, b) => {
        const ia = LABEL_ORDER.indexOf(a[0]), ib = LABEL_ORDER.indexOf(b[0]);
        if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        return a[0].localeCompare(b[0]);
    });
    for (const [label, info] of orderedLabels) {
        const hasIssues = (info.stale_datasets || []).length > 0
            || (info.gaps || []).length > 0
            || (info.count_mismatches || []).length > 0;
        const statusIcon = hasIssues ? "⚠️" : "✅";

        const card = h("div", { className: "card" });
        const header = h("div", { className: "card-header" },
            `${statusIcon} ${label} — ${info.total_snapshots} Snapshots / ${info.dataset_count} Datasets`
        );
        card.appendChild(header);
        const body = h("div", { className: "card-body" });

        // Stats row
        const statsGrid = h("div", { className: "grid grid-4" });
        statsGrid.appendChild(makeStatCard(t("per_dataset") || "Per Dataset", `${info.per_dataset_avg}`, info.configured_keep ? `keep=${info.configured_keep}` : ""));
        statsGrid.appendChild(makeStatCard(t("newest") || "Newest", info.newest_age_human || "?", ""));
        statsGrid.appendChild(makeStatCard(t("gaps_label") || "Gaps", `${(info.gaps || []).length}`, ""));
        statsGrid.appendChild(makeStatCard(t("stale_label") || "Stale", `${(info.stale_datasets || []).length}`, ""));
        body.appendChild(statsGrid);

        // Stale datasets
        if ((info.stale_datasets || []).length > 0) {
            body.appendChild(h("div", { style: "margin-top:12px;font-weight:600;color:var(--warning)" },
                `⚠️ ${t("stale_snapshots") || "Stale Snapshots"} (${info.stale_datasets.length})`));
            const tbl = _buildTable(
                [t("dataset_label") || "Dataset", t("age") || "Age", t("threshold") || "Threshold"],
                info.stale_datasets.filter(s => !s.note).map(s => [s.dataset, s.age, s.threshold])
            );
            body.appendChild(tbl);
        }

        // Gaps
        if ((info.gaps || []).length > 0) {
            body.appendChild(h("div", { style: "margin-top:12px;font-weight:600;color:var(--danger)" },
                `❌ ${t("gaps_found") || "Gaps Found"} (${info.gaps.length})`));
            const tbl = _buildTable(
                [t("dataset_label") || "Dataset", t("gap") || "Gap", t("threshold") || "Threshold"],
                info.gaps.filter(g => !g.note).map(g => [g.dataset, `${g.gap_hours}h`, `${g.threshold_hours}h`])
            );
            body.appendChild(tbl);
        }

        // Count mismatches
        if ((info.count_mismatches || []).length > 0) {
            body.appendChild(h("div", { style: "margin-top:12px;font-weight:600;color:var(--text-secondary)" },
                `ℹ️ ${t("count_mismatch") || "Count Mismatch"} (${info.count_mismatches.length})`));
            const tbl = _buildTable(
                [t("dataset_label") || "Dataset", t("actual") || "Actual", t("configured") || "Configured"],
                info.count_mismatches.filter(m => !m.note).map(m => [m.dataset, `${m.actual}`, `${m.configured}`])
            );
            body.appendChild(tbl);
        }
        // Datasets with com.sun:auto-snapshot=false are excluded from the
        // count check at every level (counts follow the source / a manual set).
        if (info.excluded_datasets > 0) {
            body.appendChild(h("p", { style: "color:var(--text-secondary);font-size:12px;margin-top:8px" },
                t("excluded_datasets_hint", String(info.excluded_datasets))));
        }

        if (!hasIssues) {
            body.appendChild(h("p", { style: "color:var(--success);margin-top:8px" }, "✅ " + (t("all_ok") || "All snapshots healthy")));
        }

        card.appendChild(body);
        container.appendChild(card);
    }

    // Missing Labels
    const missing = data.missing_labels || {};
    if (Object.keys(missing).length > 0) {
        const mCard = h("div", { className: "card" });
        mCard.appendChild(h("div", { className: "card-header" }, `⚠️ ${t("missing_labels") || "Missing Labels"}`));
        const mBody = h("div", { className: "card-body" });
        for (const [label, info] of Object.entries(missing)) {
            mBody.appendChild(h("div", { style: "margin-bottom:8px" }, [
                h("strong", {}, `${label}: `),
                h("span", {}, `${info.count} Datasets — `),
                h("code", { style: "font-size:12px" }, (info.examples || []).slice(0, 3).join(", ")),
            ]));
        }
        mCard.appendChild(mBody);
        container.appendChild(mCard);
    }

    // Manual Snapshots
    const manual = data.manual_snapshots || {};
    if (manual.total_count > 0) {
        const msCard = h("div", { className: "card" });
        msCard.appendChild(h("div", { className: "card-header" },
            `📋 ${t("manual_snapshots") || "Manual Snapshots"} (${manual.total_count} in ${manual.dataset_count} Datasets)`));
        const msBody = h("div", { className: "card-body" });
        const tbl = _buildTable(
            [t("dataset_label") || "Dataset", t("name") || "Name", t("age") || "Age"],
            (manual.examples || []).map(s => [s.dataset, s.name, s.age])
        );
        msBody.appendChild(tbl);
        msCard.appendChild(msBody);
        container.appendChild(msCard);
    }

    setContent(container);
}

function _buildTable(headers, rows) {
    const tbl = h("table");
    const thead = h("thead");
    const thr = h("tr");
    for (const hdr of headers) thr.appendChild(h("th", {}, hdr));
    thead.appendChild(thr);
    tbl.appendChild(thead);
    const tbody = h("tbody");
    for (const row of rows) {
        const tr = h("tr");
        for (const cell of row) {
            tr.appendChild(h("td", {}, cell || ""));
        }
        tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    return tbl;
}

// -- Guests (VMs/CTs) -----------------------------------------------------
// Replication status pill for a guest: green check / yellow warn / red X.
// `entry` comes from /api/pve/guest-replication; undefined = no ZFS disks found.
function _replBadge(entry) {
    if (!entry) return h("span", { className: "muted", title: t("repl_state_unknown"), style: "font-size:13px" }, "–");
    const map = {
        green: { cls: "badge-online", icon: "✓", key: "repl_state_ok" },
        yellow: { cls: "badge-warning", icon: "⚠", key: entry.reason === "lag" ? "repl_state_lag" : "repl_state_partial" },
        red: { cls: "badge-danger", icon: "✗", key: "repl_state_none" },
    };
    const m = map[entry.state] || map.red;
    const title = t(m.key) + (entry.total ? ` (${entry.tagged}/${entry.total})` : "");
    return h("span", { className: "badge " + m.cls, title, style: "font-weight:700" }, m.icon);
}

// Backup status pill, twin of _replBadge. Replication and backup protect
// against different things -- a dead disk versus ransomware or a wrong rm -- so
// they get their own column instead of one merged verdict.
// `unknown` (grey) means the storages could not be listed. That is deliberately
// NOT red: a PBS that is down would otherwise put a fault on every healthy
// guest, and an alert that cries wolf gets ignored.
function _backupBadge(entry) {
    if (!entry) return h("span", { className: "muted", title: t("bk_state_unknown"), style: "font-size:13px" }, "–");
    const map = {
        green: { cls: "badge-online", icon: "✓" },
        yellow: { cls: "badge-warning", icon: "⚠" },
        red: { cls: "badge-danger", icon: "✗" },
        unknown: { cls: "badge-stopped", icon: "?" },
    };
    const m = map[entry.state] || map.unknown;
    const parts = [t("bk_reason_" + (entry.reason || "unknown"))];
    if (entry.age_seconds != null) parts.push(t("bk_age", _formatAge(entry.age_seconds)));
    if (entry.count > 1) parts.push(t("bk_count", String(entry.count)));
    if ((entry.storages || []).length) parts.push(entry.storages.join(", "));
    // Read from the node's task log because the storage is switched off: say
    // so, since nobody looked into the backup server for this verdict.
    if (entry.source === "tasklog") parts.push(t("bk_source_tasklog"));
    return h("span", {
        className: "badge " + m.cls,
        title: parts.join(" · "),
        style: "font-weight:700",
    }, m.icon);
}

// Names the storages that could not be listed, with their error. Returns null
// when everything was readable, so callers can just skip it.
function _backupUnreadableNote(bk) {
    if (!bk) return null;
    const bad = bk.unreadable || [];
    if (!bad.length && bk.readable !== false) return null;
    const lines = bad.map(u => `${u.storage}: ${u.error}`);
    if (!lines.length && bk.error) lines.push(bk.error);
    return h("div", {
        className: "card-body",
        style: "padding-top:10px;padding-bottom:0;font-size:12px;color:var(--text-secondary)",
    }, [
        h("span", { className: "badge badge-stopped", style: "margin-right:6px" }, "?"),
        h("span", {}, t((bk.tasklog || {}).used ? "bk_tasklog_note" : "bk_unreadable_note")),
        lines.length
            ? h("div", { style: "font-family:monospace;font-size:11px;margin-top:4px" },
                lines.join(" · "))
            : null,
    ]);
}

async function viewGuests() {
    if (!requireHost()) return;
    setContent(loading());
    const [guests, pools, repl, bk, rg] = await Promise.all([
        API.get(`/api/pve/guests?host=${currentHost}`),
        API.get(`/api/pools?host=${currentHost}`),
        API.get(`/api/pve/guest-replication?host=${encodeURIComponent(currentHost)}`).catch(() => ({ states: {} })),
        API.get(`/api/pve/guest-backups?host=${encodeURIComponent(currentHost)}`).catch(() => ({ states: {} })),
        API.get(`/api/recovery/list?host=${encodeURIComponent(currentHost)}`).catch(() => ({ guests: [] })),
    ]);
    const replStates = (repl && repl.states) || {};
    const bkStates = (bk && bk.states) || {};
    const recovery = {};
    for (const r of ((rg && rg.guests) || [])) recovery[String(r.vmid)] = r;

    const all = [...(guests.vms || []), ...(guests.cts || [])];
    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("vms_containers")),
        h("p", {}, t("guests_on", currentHost)),
    ]));

    // Stats
    const statsGrid = h("div", { className: "grid grid-3", style: "margin-bottom:16px" });
    statsGrid.appendChild(makeStatCard(t("vms"), (guests.vms || []).length, ""));
    statsGrid.appendChild(makeStatCard(t("containers"), (guests.cts || []).length, ""));
    statsGrid.appendChild(makeStatCard(t("total"), all.length, ""));
    container.appendChild(statsGrid);

    // Guest table
    const tableCard = h("div", { className: "card" });
    tableCard.appendChild(h("div", { className: "card-header" }, t("all_guests")));
    // Why the backup column is grey, if it is. Without this the "?" pills look
    // like a bug in the tool rather than a storage that did not answer.
    const bkNote = _backupUnreadableNote(bk);
    if (bkNote) tableCard.appendChild(bkNote);
    if (all.length === 0) {
        tableCard.appendChild(h("div", { className: "empty-state" }, t("no_guests")));
    } else {
        const table = h("table");
        table.appendChild(h("thead", {}, h("tr", {}, [
            h("th", {}, t("vmid")), h("th", {}, t("name")), h("th", {}, t("type")),
            h("th", {}, t("status")), h("th", {}, t("repl_col")),
            h("th", {}, t("backup_col")), h("th", {}, t("actions")),
        ])));
        const tbody = h("tbody");
        for (const g of all) {
            const tr = h("tr");
            tr.appendChild(h("td", {}, h("strong", {}, g.vmid)));
            const rgInfo = recovery[String(g.vmid)];
            tr.appendChild(h("td", {}, [
                document.createTextNode(g.name),
                rgInfo ? h("span", { className: "badge badge-degraded", style: "margin-left:6px;font-size:9px",
                    title: t("rg_badge_hint", rgInfo.origin, rgInfo.snapshot) }, t("rg_badge")) : null,
            ]));
            tr.appendChild(h("td", {}, g.type === "qemu" ? "VM" : "LXC"));
            const sTd = h("td"); sTd.appendChild(statusBadge(g.status)); tr.appendChild(sTd);
            const rTd = h("td"); rTd.appendChild(_replBadge(replStates[String(g.vmid)])); tr.appendChild(rTd);
            const bTd = h("td"); bTd.appendChild(_backupBadge(bkStates[String(g.vmid)])); tr.appendChild(bTd);
            const actTd = h("td");
            const bg = h("div", { className: "btn-group" });
            // Lifecycle: status-dependent (start when stopped; graceful
            // shutdown / reboot / hard stop when running)
            const running = (g.status || "").toLowerCase() === "running";
            if (running) {
                bg.appendChild(h("button", { className: "btn btn-sm",
                    onClick: () => guestAction(g, "shutdown") }, t("guest_shutdown")));
                bg.appendChild(h("button", { className: "btn btn-sm btn-warning",
                    onClick: () => guestAction(g, "reboot") }, t("guest_reboot")));
                bg.appendChild(h("button", { className: "btn btn-sm btn-danger",
                    onClick: () => guestAction(g, "stop") }, t("guest_stop")));
            } else {
                bg.appendChild(h("button", { className: "btn btn-sm btn-success",
                    onClick: () => guestAction(g, "start") }, t("guest_start")));
            }
            bg.appendChild(h("button", {
                className: "btn btn-sm",
                onClick: () => showGuestSnapshots(g, pools),
            }, t("nav_snapshots")));
            bg.appendChild(h("button", {
                className: "btn btn-sm",
                onClick: () => createGuestSnapshot(g, pools),
            }, t("new_snapshot")));
            if (rgInfo) {
                bg.appendChild(h("button", { className: "btn btn-sm btn-danger",
                    onClick: () => cleanupRecoveryGuest(g, rgInfo) }, t("rg_cleanup_btn")));
            } else {
                bg.appendChild(h("button", { className: "btn btn-sm",
                    onClick: () => openRecoveryModal(g) }, t("rg_btn")));
            }
            actTd.appendChild(bg);
            tr.appendChild(actTd);
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        tableCard.appendChild(table);
    }
    container.appendChild(tableCard);
    setContent(container);
}

async function guestAction(guest, action) {
    const label = `${guest.type === "qemu" ? "VM" : "LXC"} ${guest.vmid} (${guest.name})`;
    // start is harmless; everything else interrupts the guest -> confirm
    if (action !== "start" && !confirm(t("guest_action_confirm_" + action, label))) return;
    toast(t("guest_action_running", label), "info");
    const r = await API.post("/api/pve/guest-action", {
        host: currentHost, vmid: guest.vmid, type: guest.type, action,
    });
    if (r.success) {
        toast(t("guest_action_ok", label), "success");
    } else {
        toast((r.error || r.stderr || t("guest_action_failed")), "error");
    }
    viewGuests();
}

async function showGuestSnapshots(guest, pools) {
    const guestType = guest.type.toUpperCase();
    await openModalAsync(`${t("nav_snapshots")}: ${guestType} ${guest.vmid}`,
                         () => _guestSnapshotsHtml(guest, pools, guestType));
}

async function _guestSnapshotsHtml(guest, pools, guestType) {
    const poolName = pools.length > 0 ? pools[0].name : "rpool";
    const snaps = await API.get(`/api/pve/guest-snapshots?host=${encodeURIComponent(currentHost)}` +
        `&pool=${encodeURIComponent(poolName)}&vmid=${encodeURIComponent(guest.vmid)}` +
        `&type=${encodeURIComponent(guest.type)}`);

    let html = `<p style="margin-bottom:12px">${escapeHtml(t("snapshots_for", guestType, guest.vmid, guest.name))}</p>`;
    if (snaps.length === 0) {
        html += `<p style="color:var(--text-secondary)">${escapeHtml(t("no_guest_snapshots"))}</p>`;
    } else {
        html += `<table><thead><tr><th>${escapeHtml(t("snapshot"))}</th><th title="${escapeHtml(t("snap_frees_hint"))}">${escapeHtml(t("snap_frees"))}</th><th>${escapeHtml(t("refer"))}</th><th>${escapeHtml(t("created"))}</th><th>${escapeHtml(t("actions"))}</th></tr></thead><tbody>`;
        for (const s of snaps) {
            const isLxc = guest.type === "lxc";
            html += `<tr>
                <td><strong>${escapeHtml(s.snapshot)}</strong><br><span style="font-size:11px;color:var(--text-secondary)">${escapeHtml(s.dataset)}</span></td>
                <td>${s.used}</td><td>${s.refer}</td><td style="font-size:12px">${escapeHtml(s.creation)}</td>
                <td>
                    <div class="btn-group">
                        <button class="btn btn-sm btn-warning" ${dataAction("rollbackGuestSnap", s.full_name)}>${escapeHtml(t("rollback"))}</button>
                        ${isLxc ? `<button class="btn btn-sm btn-success" ${dataAction("openFileRestore", s.full_name)}>${escapeHtml(t("restore_files"))}</button>` : ''}
                        ${!isLxc ? `<button class="btn btn-sm btn-success" ${dataAction("openVmFileRestore", s.full_name)}>${escapeHtml(t("restore_files"))}</button>` : ''}
                    </div>
                </td>
            </tr>`;
        }
        html += '</tbody></table>';
    }
    return html;
}

async function createGuestSnapshot(guest, pools) {
    const poolName = pools.length > 0 ? pools[0].name : "rpool";
    const prefix = guest.type === "lxc" ? "subvol" : "vm";
    const dataset = `${poolName}/data/${prefix}-${guest.vmid}-disk-0`;
    const snapName = prompt(t("snapshot_name"), `manual-${Math.floor(Date.now() / 1000)}`);
    if (!snapName) return;
    const r = await API.post("/api/snapshots/create", { host: currentHost, dataset, name: snapName });
    toast(r.success ? t("snapshot_created") : (r.stderr || t("check_dataset_path")), r.success ? "success" : "error");
}


// ---------------------------------------------------------------------------
// Recovery guest from a snapshot
// ---------------------------------------------------------------------------
// Every disk of the guest cloned at one snapshot label into <pool>/clone, a
// config without NIC and with onboot 0, not started. The clones pin the
// origin snapshots until the recovery guest is cleaned up, which is why the
// table shows recovery guests with their own badge and a cleanup button.

async function openRecoveryModal(g) {
    const label = `${g.type === "qemu" ? "VM" : "LXC"} ${g.vmid} (${g.name})`;
    const rendered = await openModalAsync(t("rg_title", label), async () => {
        const pv = await API.get(`/api/recovery/preview?host=${encodeURIComponent(currentHost)}` +
            `&vmid=${encodeURIComponent(g.vmid)}&type=${encodeURIComponent(g.type)}`);
        if (!pv.success) return `<p style="color:var(--danger)">${escapeHtml(pv.error || t("failed"))}</p>`;
        const mono = "font-family:monospace;font-size:12px";
        let html = `<p style="margin-bottom:10px">${escapeHtml(t("rg_intro"))}</p>`;
        html += `<table style="margin-bottom:10px"><thead><tr><th>${escapeHtml(t("rg_disk"))}</th><th>${escapeHtml(t("dataset_label"))}</th><th>${escapeHtml(t("used"))}</th></tr></thead><tbody>`;
        for (const d of pv.disks) {
            html += `<tr><td style="${mono}">${escapeHtml(d.key)}</td><td style="${mono}">${escapeHtml(d.dataset)}</td><td>${escapeHtml(d.used || "")}</td></tr>`;
        }
        html += `</tbody></table>`;
        if ((pv.left_out || []).length) {
            html += `<div style="margin:8px 0;padding:8px 10px;border:1px solid var(--warning,#d29922);border-radius:6px;font-size:12px">
                <div style="color:var(--warning,#d29922);font-weight:600">${escapeHtml(t("rg_left_out", pv.left_out.length))}</div>` +
                pv.left_out.map(e => `<div style="${mono}">${escapeHtml(e.key)}: ${escapeHtml(e.value)} <span style="color:var(--text-secondary)">(${escapeHtml(t("rg_reason_" + e.reason))})</span></div>`).join("") +
                `<div style="color:var(--text-secondary);margin-top:4px">${escapeHtml(t("rg_left_out_hint"))}</div></div>`;
        }
        for (const b of pv.blockers) {
            const key = b.startsWith("cross_pool") ? "rg_cross_pool" : b.startsWith("unresolved") ? "rg_unresolved" : "rg_no_disks";
            html += `<p style="color:var(--danger)">${escapeHtml(t(key))} <span style="${mono}">${escapeHtml(b.split(": ").slice(1).join(": "))}</span></p>`;
        }
        const partial = pv.snapshots.filter(s => !s.on_all);
        if (pv.usable.length) {
            html += `<label style="display:block;margin-top:8px">${escapeHtml(t("rg_snapshot"))}
                <select id="rg-snap" style="width:100%;margin-top:4px;${mono}">` +
                pv.usable.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("") +
                `</select></label>`;
        } else {
            html += `<p style="color:var(--danger);margin-top:8px">${escapeHtml(t("rg_snapshot_none"))}</p>`;
        }
        if (partial.length) {
            html += `<details style="margin-top:6px;font-size:12px;color:var(--text-secondary)"><summary>${escapeHtml(t("rg_snapshot_partial", partial.length))}</summary>` +
                partial.map(s => `<div style="${mono}">${escapeHtml(s.name)} — ${escapeHtml(t("rg_missing_on", s.missing.join(", ")))}</div>`).join("") +
                `</details>`;
        }
        html += `<label style="display:block;margin-top:10px">${escapeHtml(t("rg_new_vmid"))}
            <input id="rg-vmid" type="text" inputmode="numeric" pattern="[0-9]*" value="${escapeHtml(pv.next_vmid || "")}" style="width:120px;margin-left:8px"></label>`;
        html += `<p style="margin-top:10px;font-size:12px;color:var(--text-secondary)">` +
            escapeHtml(t("rg_storage_line", pv.root, pv.storage)) + " " +
            escapeHtml(pv.storage_exists ? t("rg_storage_existing") : t("rg_storage_new")) + `</p>`;
        html += `<p style="font-size:12px;color:var(--text-secondary)">${escapeHtml(t("rg_no_nic_note"))}</p>`;
        html += `<p style="font-size:12px;color:var(--text-secondary)">${escapeHtml(t("rg_pin_note"))}</p>`;
        const can = pv.usable.length && !pv.blockers.length;
        html += `<div style="margin-top:12px"><button class="btn btn-primary" id="rg-create" ${can ? "" : "disabled"}>${escapeHtml(t("rg_create"))}</button></div>`;
        html += `<div id="rg-progress" style="margin-top:10px;${mono};white-space:pre-wrap"></div>`;
        return html;
    });
    if (!rendered) return;
    const btn = document.getElementById("rg-create");
    if (!btn) return;
    btn.onclick = async () => {
        const snap = (document.getElementById("rg-snap") || {}).value || "";
        const newVmid = (document.getElementById("rg-vmid") || {}).value || "";
        if (!snap) return;
        btn.disabled = true;
        const prog = document.getElementById("rg-progress");
        const r = await API.post("/api/recovery/create", {
            host: currentHost, vmid: g.vmid, type: g.type, snapshot: snap, new_vmid: newVmid.trim(),
        });
        if (!r.success || !r.task_id) {
            toast(r.error || t("rg_failed"), "error");
            btn.disabled = false;
            return;
        }
        toast(t("rg_started"), "info");
        pollReplicationTask(r.task_id, {
            onTick: (rec) => { if (prog) prog.textContent = (rec.log || []).map(l => l.msg).join("\n"); },
            onDone: (rec) => {
                const res = rec.result || {};
                if (prog) prog.textContent = (rec.log || []).map(l => l.msg).join("\n");
                if (res.success) {
                    toast(t("rg_done", res.new_vmid), "success");
                    if ((res.holds_left || []).length) toast(t("rg_holds_left", res.holds_left.join(", ")), "warning");
                    closeModal();
                    viewGuests();
                } else {
                    toast(res.error || t("rg_failed"), "error");
                    if (prog) prog.textContent += "\n" + (res.error || "");
                    btn.disabled = false;
                }
            },
            onError: (e) => { toast(e || t("rg_failed"), "error"); btn.disabled = false; },
        });
    };
}

async function cleanupRecoveryGuest(g, info) {
    const label = `${g.type === "qemu" ? "VM" : "LXC"} ${g.vmid} (${g.name})`;
    if (!confirm(t("rg_cleanup_confirm", label, info.origin || "?", info.snapshot || "?"))) return;
    const r = await API.post("/api/recovery/destroy", { host: currentHost, vmid: g.vmid, type: g.type });
    if (!r.success || !r.task_id) { toast(r.error || t("rg_cleanup_failed"), "error"); return; }
    toast(t("rg_cleanup_started"), "info");
    pollReplicationTask(r.task_id, {
        onDone: (rec) => {
            const res = rec.result || {};
            if (!res.success) { toast(res.error || t("rg_cleanup_failed"), "error"); return; }
            const held = Object.keys(res.still_held || {});
            if ((res.holds_left || []).length) toast(t("rg_holds_left", res.holds_left.join(", ")), "warning");
            if (held.length) toast(t("rg_cleanup_pinned", held.join(", ")), "warning");
            else toast(t("rg_cleanup_done", g.vmid), "success");
            viewGuests();
        },
        onError: (e) => toast(e || t("rg_cleanup_failed"), "error"),
    });
}

// Global guest snap actions
window.rollbackGuestSnap = async function(fullName) {
    const m = fullName.match(/\/(vm|subvol)-(\d+)-disk-/);
    const guest = m ? { vmid: m[2], vm_type: m[1] === "subvol" ? "lxc" : "qemu" } : null;
    let msg = t("rollback_confirm", fullName);
    if (guest) {
        const guestType = guest.vm_type === "qemu" ? "VM" : "LXC";
        msg += t("rollback_guest_hint", guestType, guest.vmid);
    }
    if (!confirm(msg)) return;
    const payload = { host: currentHost, snapshot: fullName, force: true, destroy_recent: true };
    if (guest) { payload.stop_guest = true; payload.vmid = guest.vmid; payload.vm_type = guest.vm_type; }
    toast(t("performing_rollback"), "info");
    const r = await API.post("/api/snapshots/rollback", payload);
    toast(r.success ? t("rollback_completed") : (r.stderr || t("rollback_failed")), r.success ? "success" : "error");
    closeModal();
};

window.destroyGuestSnap = async function(fullName) {
    if (!confirm(t("delete_snap_confirm", fullName))) return;
    const r = await API.post("/api/snapshots/destroy", { host: currentHost, snapshot: fullName });
    toast(r.success ? t("snapshot_deleted") : (r.stderr || t("failed")), r.success ? "success" : "error");
    closeModal();
};

// ---------------------------------------------------------------------------
// File-Level Restore (LXC)
// ---------------------------------------------------------------------------
let _restoreSession = null;

window.openFileRestore = async function(snapshotFullName) {
    closeModal();
    toast(t("mounting_snapshot"), "info");
    const r = await API.post("/api/restore/mount", { host: currentHost, snapshot: snapshotFullName });
    if (!r.success) {
        toast(r.stderr || t("mount_failed"), "error");
        return;
    }
    _restoreSession = {
        clone_ds: r.clone_ds,
        mount_path: r.mount_path,
        snapshot: snapshotFullName,
    };
    toast(t("snapshot_mounted"), "success");
    browseRestorePath("");
};

async function browseRestorePath(subpath) {
    if (!_restoreSession) return;
    const { mount_path, snapshot, clone_ds } = _restoreSession;
    const snapLabel = snapshot.includes("@") ? snapshot.split("@")[1] : snapshot;

    const pathParts = subpath ? subpath.split("/").filter(Boolean) : [];
    let breadcrumb = `<span class="restore-crumb" ${dataAction("browseRestorePath", "")}>/</span>`;
    let cumulative = "";
    for (const part of pathParts) {
        cumulative += (cumulative ? "/" : "") + part;
        const p = cumulative;
        breadcrumb += ` / <span class="restore-crumb" ${dataAction("browseRestorePath", p)}>${escapeHtml(part)}</span>`;
    }

    const modalHtml = `
        <div style="margin-bottom:12px">
            <div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px">${escapeHtml(t("snapshot"))}: <strong>${escapeHtml(snapLabel)}</strong></div>
            <div style="font-size:13px;padding:6px 10px;background:var(--bg-primary);border:1px solid var(--border);border-radius:6px;font-family:monospace">
                ${breadcrumb}
            </div>
        </div>
        <div id="restore-file-list">
            <div class="loading-placeholder"><span class="spinner"></span> ${t("loading")}</div>
        </div>
        <div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center">
            <span style="font-size:11px;color:var(--text-secondary)">${escapeHtml(t("file_restore_hint"))}</span>
            <button class="btn btn-sm btn-danger" ${dataAction("closeFileRestore")}>${escapeHtml(t("close_unmount"))}</button>
        </div>
    `;

    openModal(t("file_restore"), modalHtml);

    const r = await API.get(`/api/restore/browse?host=${currentHost}&mount_path=${encodeURIComponent(mount_path)}&path=${encodeURIComponent(subpath)}`);
    const listEl = document.getElementById("restore-file-list");
    if (!listEl) return;

    if (!r.success) {
        listEl.innerHTML = `<div style="color:var(--danger)">${escapeHtml(r.stderr || t("failed"))}</div>`;
        return;
    }

    if (r.entries.length === 0) {
        listEl.innerHTML = `<div style="color:var(--text-secondary)">${escapeHtml(t("empty_directory"))}</div>`;
        return;
    }

    const sorted = r.entries.sort((a, b) => {
        if (a.type === "dir" && b.type !== "dir") return -1;
        if (a.type !== "dir" && b.type === "dir") return 1;
        return a.name.localeCompare(b.name);
    });

    let tableHtml = `<table><thead><tr><th style="width:24px"></th><th>${escapeHtml(t("name"))}</th><th>${escapeHtml(t("size"))}</th><th>${escapeHtml(t("created"))}</th><th>${escapeHtml(t("actions"))}</th></tr></thead><tbody>`;
    if (subpath) {
        const parentPath = pathParts.slice(0, -1).join("/");
        tableHtml += `<tr style="cursor:pointer" ${dataAction("browseRestorePath", parentPath)}>
            <td style="font-size:16px">&#x1F519;</td><td colspan="3" style="color:var(--accent)">..</td><td></td></tr>`;
    }

    for (const entry of sorted) {
        const entryPath = subpath ? `${subpath}/${entry.name}` : entry.name;
        const icon = entry.type === "dir" ? "&#x1F4C1;" : (entry.type === "link" ? "&#x1F517;" : "&#x1F4C4;");
        const nameStyle = entry.type === "dir" ? "color:var(--accent);cursor:pointer" : "";
        const nameClick = entry.type === "dir" ? dataAction("browseRestorePath", entryPath) : "";
        const sizeDisplay = entry.type === "dir" ? "-" : entry.size;

        let actions = "";
        if (entry.type === "file") {
            actions += `<button class="btn btn-sm" ${dataAction("previewRestoreFile", entryPath)}>${escapeHtml(t("preview"))}</button> `;
            actions += `<button class="btn btn-sm btn-success" ${dataAction("restoreFile", entryPath)}>${escapeHtml(t("restore"))}</button>`;
        } else if (entry.type === "dir") {
            actions += `<button class="btn btn-sm btn-success" ${dataAction("restoreDir", entryPath)}>${escapeHtml(t("restore_dir"))}</button>`;
        }

        tableHtml += `<tr>
            <td style="font-size:14px">${icon}</td>
            <td style="${nameStyle}" ${nameClick}>${escapeHtml(entry.name)}</td>
            <td style="font-size:12px;color:var(--text-secondary)">${escapeHtml(sizeDisplay)}</td>
            <td style="font-size:11px;color:var(--text-secondary)">${escapeHtml(entry.date)}</td>
            <td><div class="btn-group">${actions}</div></td>
        </tr>`;
    }
    tableHtml += '</tbody></table>';
    listEl.innerHTML = tableHtml;
}

window.previewRestoreFile = async function(filePath) {
    if (!_restoreSession) return;
    const r = await API.get(`/api/restore/preview?host=${currentHost}&mount_path=${encodeURIComponent(_restoreSession.mount_path)}&file=${encodeURIComponent(filePath)}`);
    const fileName = filePath.split("/").pop();
    const previewDiv = document.getElementById("restore-file-list");
    if (!previewDiv) return;
    const prevContent = previewDiv.innerHTML;
    previewDiv.innerHTML = `
        <div style="margin-bottom:8px;display:flex;justify-content:space-between;align-items:center">
            <strong>${escapeHtml(fileName)}</strong>
            <button class="btn btn-sm" ${dataAction("restoreBackView", "file")}>${escapeHtml(t("back"))}</button>
        </div>
        <pre class="output" style="max-height:400px">${escapeHtml(r.success ? r.stdout : (r.stderr || t("cannot_preview")))}</pre>
    `;
    window._prevRestoreContent = prevContent;
};

window.restoreFile = async function(filePath) {
    if (!_restoreSession) return;
    const ds = _restoreSession.snapshot.split("@")[0];
    const defaultDest = filePath.startsWith("/") ? filePath : `/${filePath}`;
    const dest = prompt(t("restore_to_prompt"), defaultDest);
    if (!dest) return;

    const mountInfo = await API.get(`/api/datasets/properties?host=${currentHost}&dataset=${ds}`);
    let liveMountpoint = "";
    if (mountInfo.stdout) {
        const m = mountInfo.stdout.match(/mountpoint\s+(\S+)\s+/);
        if (m) liveMountpoint = m[1];
    }
    const fullDest = liveMountpoint ? `${liveMountpoint}/${dest.replace(/^\//, '')}` : dest;

    if (!confirm(t("restore_file_confirm", filePath, fullDest))) return;

    toast(t("restoring_file"), "info");
    const r = await API.post("/api/restore/file", {
        host: currentHost,
        mount_path: _restoreSession.mount_path,
        file_path: filePath,
        dest_path: fullDest,
    });
    toast(r.success ? t("file_restored", fullDest) : (r.stderr || t("restore_failed")), r.success ? "success" : "error");
};

window.restoreDir = async function(dirPath) {
    if (!_restoreSession) return;
    const ds = _restoreSession.snapshot.split("@")[0];
    const defaultDest = dirPath.startsWith("/") ? dirPath : `/${dirPath}`;
    const dest = prompt(t("restore_dir_to_prompt"), defaultDest);
    if (!dest) return;

    const mountInfo = await API.get(`/api/datasets/properties?host=${currentHost}&dataset=${ds}`);
    let liveMountpoint = "";
    if (mountInfo.stdout) {
        const m = mountInfo.stdout.match(/mountpoint\s+(\S+)\s+/);
        if (m) liveMountpoint = m[1];
    }
    const fullDest = liveMountpoint ? `${liveMountpoint}/${dest.replace(/^\//, '')}` : dest;

    if (!confirm(t("restore_dir_confirm", dirPath, fullDest))) return;

    toast(t("restoring_directory"), "info");
    const r = await API.post("/api/restore/directory", {
        host: currentHost,
        mount_path: _restoreSession.mount_path,
        dir_path: dirPath,
        dest_path: fullDest,
    });
    toast(r.success ? t("dir_restored", fullDest) : (r.stderr || t("restore_failed")), r.success ? "success" : "error");
};

window.closeFileRestore = function() {
    closeModal();
};

// ---------------------------------------------------------------------------
// File-Level Restore (VM — Zvol via kpartx)
// ---------------------------------------------------------------------------
let _zvolRestoreSession = null;

window.openVmFileRestore = async function(snapshotFullName) {
    closeModal();
    toast(t("mounting_snapshot") || "Mounting snapshot...", "info");

    const r = await API.post("/api/restore/zvol/mount", { host: currentHost, snapshot: snapshotFullName });
    if (!r.success) {
        toast(r.error || t("mount_failed"), "error");
        return;
    }

    _zvolRestoreSession = {
        snapshot: snapshotFullName,
        zvol_dev: r.zvol_dev,
        partitions: r.partitions || [],
        mount_path: null,
    };

    // Show partition selection
    showPartitionSelect();
};

function showPartitionSelect() {
    const sess = _zvolRestoreSession;
    if (!sess) return;

    const snapLabel = sess.snapshot.includes("@") ? sess.snapshot.split("@")[1] : sess.snapshot;
    const dsName = sess.snapshot.includes("@") ? sess.snapshot.split("@")[0] : "";

    let html = `
        <div style="margin-bottom:16px">
            <div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px">${escapeHtml(t("snapshot") || "Snapshot")}: <strong>${escapeHtml(snapLabel)}</strong></div>
            <div style="font-size:11px;color:var(--text-secondary)">${escapeHtml(dsName)}</div>
        </div>
    `;

    if (sess.partitions.length === 0) {
        html += `<div style="color:var(--warning);padding:16px">${escapeHtml(t("no_partitions") || "No mountable partitions found. The volume may use LVM or an unsupported filesystem.")}</div>`;
    } else {
        html += `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px">`;
        for (const p of sess.partitions) {
            const isEncrypted = p.encrypted === true;
            const isMountable = p.mountable !== false;
            const fsUpper = (p.fstype || "").toUpperCase();
            const fsIcon = isEncrypted ? "🔒" : (fsUpper === "NTFS" ? "🪟" : (fsUpper === "VFAT" ? "💽" : "🐧"));
            const labelText = p.label ? ` — ${p.label}` : "";

            if (isEncrypted) {
                html += `
                    <div class="card" style="opacity:0.5;cursor:not-allowed;border-color:var(--danger)">
                        <div class="card-body" style="padding:16px;text-align:center">
                            <div style="font-size:28px;margin-bottom:8px">${fsIcon}</div>
                            <div style="font-weight:700">${escapeHtml(p.name)}</div>
                            <div style="font-size:13px;color:var(--danger);margin-top:4px">
                                ${escapeHtml(fsUpper)} · ${escapeHtml(p.size)}${escapeHtml(labelText)}
                            </div>
                            <div style="font-size:11px;color:var(--danger);margin-top:6px">${escapeHtml(t("encrypted_partition") || "Encrypted — cannot mount")}</div>
                        </div>
                    </div>
                `;
            } else if (isMountable) {
                html += `
                    <div class="card card-hover-accent" style="cursor:pointer;transition:border-color 0.2s" ${dataAction("mountZvolPartition", p.device, p.fstype)}>
                        <div class="card-body" style="padding:16px;text-align:center">
                            <div style="font-size:28px;margin-bottom:8px">${fsIcon}</div>
                            <div style="font-weight:700">${escapeHtml(p.name)}</div>
                            <div style="font-size:13px;color:var(--text-secondary);margin-top:4px">
                                ${escapeHtml(fsUpper)} · ${escapeHtml(p.size)}${escapeHtml(labelText)}
                            </div>
                        </div>
                    </div>
                `;
            }
        }
        html += `</div>`;
    }

    html += `
        <div style="margin-top:16px;padding-top:12px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center">
            <span style="font-size:11px;color:var(--text-secondary)">${escapeHtml(t("select_partition_hint") || "Select a partition to browse files")}</span>
            <button class="btn btn-sm btn-danger" ${dataAction("closeVmRestore")}>${escapeHtml(t("close_unmount") || "Close & Unmount")}</button>
        </div>
    `;

    openModal(t("vm_file_restore") || "VM File Restore", html);
}

window.mountZvolPartition = async function(device, fstype) {
    toast(t("mounting_partition") || "Mounting partition...", "info");

    const r = await API.post("/api/restore/zvol/partition", { host: currentHost, device, fstype });
    if (!r.success) {
        toast(r.error || t("mount_failed"), "error");
        return;
    }

    _zvolRestoreSession.mount_path = r.mount_path;
    _zvolRestoreSession.mounted_device = device;

    // Reuse the existing LXC file browser with the zvol mount path
    _restoreSession = {
        clone_ds: null,
        mount_path: r.mount_path,
        snapshot: _zvolRestoreSession.snapshot,
        _isZvol: true,
        _zvol_dev: _zvolRestoreSession.zvol_dev,
    };

    toast(t("partition_mounted") || "Partition mounted", "success");
    browseZvolPath("");
};

async function browseZvolPath(subpath) {
    const sess = _zvolRestoreSession;
    if (!sess || !sess.mount_path) return;

    const snapLabel = sess.snapshot.includes("@") ? sess.snapshot.split("@")[1] : sess.snapshot;
    const pathParts = subpath ? subpath.split("/").filter(Boolean) : [];
    let breadcrumb = `<span class="restore-crumb" ${dataAction("browseZvolPath", "")}>/</span>`;
    let cumulative = "";
    for (const part of pathParts) {
        cumulative += (cumulative ? "/" : "") + part;
        const p = cumulative;
        breadcrumb += ` / <span class="restore-crumb" ${dataAction("browseZvolPath", p)}>${escapeHtml(part)}</span>`;
    }

    const modalHtml = `
        <div style="margin-bottom:12px">
            <div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px">${escapeHtml(t("snapshot") || "Snapshot")}: <strong>${escapeHtml(snapLabel)}</strong></div>
            <div style="font-size:13px;padding:6px 10px;background:var(--bg-primary);border:1px solid var(--border);border-radius:6px;font-family:monospace">
                ${breadcrumb}
            </div>
        </div>
        <div id="zvol-file-list">
            <div class="loading-placeholder"><span class="spinner"></span> ${t("loading") || "Loading..."}</div>
        </div>
        <div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center">
            <div>
                <button class="btn btn-sm" ${dataAction("showPartitionSelect")} style="margin-right:8px">${escapeHtml(t("back_to_partitions") || "← Partitions")}</button>
                <span style="font-size:11px;color:var(--text-secondary)">${escapeHtml(t("vm_restore_hint") || "Browse and download files from the VM snapshot")}</span>
            </div>
            <button class="btn btn-sm btn-danger" ${dataAction("closeVmRestore")}>${escapeHtml(t("close_unmount") || "Close & Unmount")}</button>
        </div>
    `;

    openModal(t("vm_file_restore") || "VM File Restore", modalHtml);

    const r = await API.get(`/api/restore/browse?host=${currentHost}&mount_path=${encodeURIComponent(sess.mount_path)}&path=${encodeURIComponent(subpath)}`);
    const listEl = document.getElementById("zvol-file-list");
    if (!listEl) return;

    if (!r.success) {
        listEl.innerHTML = `<div style="color:var(--danger)">${escapeHtml(r.stderr || t("failed"))}</div>`;
        return;
    }

    if (r.entries.length === 0) {
        listEl.innerHTML = `<div style="color:var(--text-secondary)">${escapeHtml(t("empty_directory") || "Empty directory")}</div>`;
        return;
    }

    const sorted = r.entries.sort((a, b) => {
        if (a.type === "dir" && b.type !== "dir") return -1;
        if (a.type !== "dir" && b.type === "dir") return 1;
        return a.name.localeCompare(b.name);
    });

    let tableHtml = `<table><thead><tr><th style="width:24px"></th><th>${escapeHtml(t("name"))}</th><th>${escapeHtml(t("size"))}</th><th>${escapeHtml(t("created") || "Date")}</th><th>${escapeHtml(t("actions"))}</th></tr></thead><tbody>`;
    if (subpath) {
        const parentPath = pathParts.slice(0, -1).join("/");
        tableHtml += `<tr style="cursor:pointer" ${dataAction("browseZvolPath", parentPath)}>
            <td style="font-size:16px">&#x1F519;</td><td colspan="3" style="color:var(--accent)">..</td><td></td></tr>`;
    }

    for (const entry of sorted) {
        const entryPath = subpath ? `${subpath}/${entry.name}` : entry.name;
        const icon = entry.type === "dir" ? "&#x1F4C1;" : (entry.type === "link" ? "&#x1F517;" : "&#x1F4C4;");
        const nameStyle = entry.type === "dir" ? "color:var(--accent);cursor:pointer" : "";
        const nameClick = entry.type === "dir" ? dataAction("browseZvolPath", entryPath) : "";
        const sizeDisplay = entry.type === "dir" ? "-" : entry.size;

        let actions = "";
        if (entry.type === "file") {
            actions += `<button class="btn btn-sm" ${dataAction("previewZvolFile", entryPath)}>${escapeHtml(t("preview"))}</button> `;
            actions += `<button class="btn btn-sm btn-success" ${dataAction("downloadZvolFile", entryPath)}>${escapeHtml(t("download") || "Download")}</button>`;
        } else if (entry.type === "dir") {
            actions += `<button class="btn btn-sm" ${dataAction("browseZvolPath", entryPath)}>${escapeHtml(t("open") || "Open")}</button>`;
        }

        tableHtml += `<tr>
            <td style="font-size:14px">${icon}</td>
            <td style="${nameStyle}" ${nameClick}>${escapeHtml(entry.name)}</td>
            <td style="font-size:12px;color:var(--text-secondary)">${escapeHtml(sizeDisplay)}</td>
            <td style="font-size:11px;color:var(--text-secondary)">${escapeHtml(entry.date)}</td>
            <td><div class="btn-group">${actions}</div></td>
        </tr>`;
    }
    tableHtml += '</tbody></table>';
    listEl.innerHTML = tableHtml;
}

window.previewZvolFile = async function(filePath) {
    const sess = _zvolRestoreSession;
    if (!sess || !sess.mount_path) return;
    const r = await API.get(`/api/restore/preview?host=${currentHost}&mount_path=${encodeURIComponent(sess.mount_path)}&file=${encodeURIComponent(filePath)}`);
    const fileName = filePath.split("/").pop();
    const listEl = document.getElementById("zvol-file-list");
    if (!listEl) return;
    const prevContent = listEl.innerHTML;
    listEl.innerHTML = `
        <div style="margin-bottom:8px;display:flex;justify-content:space-between;align-items:center">
            <strong>${escapeHtml(fileName)}</strong>
            <button class="btn btn-sm" ${dataAction("restoreBackView", "zvol")}>${escapeHtml(t("back"))}</button>
        </div>
        <pre class="output" style="max-height:400px">${escapeHtml(r.success ? r.stdout : (r.stderr || t("cannot_preview") || "Cannot preview"))}</pre>
    `;
    window._prevZvolContent = prevContent;
};

window.downloadZvolFile = async function(filePath) {
    const sess = _zvolRestoreSession;
    if (!sess || !sess.mount_path) return;
    const r = await API.get(`/api/restore/preview?host=${currentHost}&mount_path=${encodeURIComponent(sess.mount_path)}&file=${encodeURIComponent(filePath)}`);
    if (!r.success) {
        toast(r.stderr || t("failed"), "error");
        return;
    }
    // Trigger browser download
    const fileName = filePath.split("/").pop();
    const blob = new Blob([r.stdout || ""], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast(`${fileName} ${t("downloaded") || "downloaded"}`, "success");
};

window.closeVmRestore = function() {
    // closeModal() handles the actual cleanup of _zvolRestoreSession
    closeModal();
};

// -- Auto-Snapshot ---------------------------------------------------------
async function viewAutoSnapshot() {
    if (!requireHost()) return;
    setContent(loading());
    const [status, datasets] = await Promise.all([
        API.get(`/api/auto-snapshot/status?host=${currentHost}`),
        API.get(`/api/datasets?host=${currentHost}`),
    ]);

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, "ZFS Auto-Snapshot"),
        h("p", {}, `Auto-snapshot configuration on ${currentHost}`),
    ]));

    const statusCard = h("div", { className: "card" });
    statusCard.appendChild(h("div", { className: "card-header" }, [
        h("span", {}, t("status")),
        h("span", { className: `badge ${status.installed ? "badge-online" : "badge-offline"}` },
            status.installed ? "Installed" : "Not Installed"),
    ]));
    const statusBody = h("div", { className: "card-body" });
    if (status.cron_config) {
        statusBody.appendChild(h("h4", { style: "margin-bottom:8px" }, "Cron Configuration"));
        statusBody.appendChild(h("pre", { className: "output" }, status.cron_config));
    }
    if (status.timers) {
        statusBody.appendChild(h("h4", { style: "margin:12px 0 8px" }, "Systemd Timers"));
        statusBody.appendChild(h("pre", { className: "output" }, status.timers));
    }
    if (!status.cron_config && !status.timers) {
        statusBody.appendChild(h("p", { style: "color:var(--text-secondary)" }, "No auto-snapshot schedule detected."));
    }
    statusCard.appendChild(statusBody);
    container.appendChild(statusCard);

    const dsCard = h("div", { className: "card" });
    dsCard.appendChild(h("div", { className: "card-header" }, "Dataset Auto-Snapshot Settings"));
    const table = h("table");
    table.appendChild(h("thead", {}, h("tr", {}, [
        h("th", {}, t("dataset_label")),
        h("th", { style: "text-align:center;width:160px" }, "Auto-Snapshot"),
        h("th", { style: "text-align:right" }, t("actions")),
    ])));
    const tbody = h("tbody", { id: "autosnap-tbody" });
    table.appendChild(tbody);
    dsCard.appendChild(table);
    container.appendChild(dsCard);
    setContent(container);

    const tbodyEl = document.getElementById("autosnap-tbody");
    for (const ds of datasets) {
        const prop = await API.get(`/api/auto-snapshot/property?host=${currentHost}&dataset=${ds.name}`);
        const val = prop.value;
        const source = prop.source || "";
        const isActive = val === "true";
        const isInactive = val === "false";
        const isInherited = source.startsWith("inherited") || source === "default";

        const tr = h("tr");
        tr.appendChild(h("td", {}, ds.name));

        const valTd = h("td", { style: "text-align:center" });
        if (isActive) {
            const wrap = h("span", { style: "display:inline-flex;align-items:center;gap:6px" });
            wrap.appendChild(h("span", { style: "color:var(--success);font-size:20px;line-height:1" }, "\u2714"));
            if (isInherited) wrap.appendChild(h("span", { style: "font-size:10px;color:var(--text-secondary)" }, "(inherited)"));
            valTd.appendChild(wrap);
        } else if (isInactive) {
            const wrap = h("span", { style: "display:inline-flex;align-items:center;gap:6px" });
            wrap.appendChild(h("span", { style: "color:var(--danger);font-size:20px;line-height:1" }, "\u2718"));
            if (isInherited) wrap.appendChild(h("span", { style: "font-size:10px;color:var(--text-secondary)" }, "(inherited)"));
            valTd.appendChild(wrap);
        } else {
            valTd.appendChild(h("span", { style: "color:var(--text-secondary);font-size:13px" }, "not set"));
        }
        tr.appendChild(valTd);

        const actTd = h("td", { style: "text-align:right" });
        const bg = h("div", { className: "btn-group", style: "justify-content:flex-end" });
        const enableBtn = h("button", { className: "btn btn-sm btn-success" }, t("enabled"));
        const disableBtn = h("button", { className: "btn btn-sm btn-danger" }, t("disabled"));

        if (isActive) {
            enableBtn.disabled = true;
            enableBtn.style.opacity = "0.35";
            enableBtn.style.cursor = "not-allowed";
            disableBtn.addEventListener("click", () => toggleAutoSnap(ds.name, false));
        } else if (isInactive) {
            disableBtn.disabled = true;
            disableBtn.style.opacity = "0.35";
            disableBtn.style.cursor = "not-allowed";
            enableBtn.addEventListener("click", () => toggleAutoSnap(ds.name, true));
        } else {
            enableBtn.addEventListener("click", () => toggleAutoSnap(ds.name, true));
            disableBtn.addEventListener("click", () => toggleAutoSnap(ds.name, false));
        }

        bg.appendChild(enableBtn);
        bg.appendChild(disableBtn);
        actTd.appendChild(bg);
        tr.appendChild(actTd);
        tbodyEl.appendChild(tr);
    }
}

async function toggleAutoSnap(ds, enabled) {
    const r = await API.post("/api/auto-snapshot/set", { host: currentHost, dataset: ds, enabled });
    toast(r.success ? `Auto-snapshot ${enabled ? "enabled" : "disabled"} for ${ds}` : (r.stderr || t("failed")),
        r.success ? "success" : "error");
    viewAutoSnapshot();
}

// -- Health ----------------------------------------------------------------
async function renderArcEditor(container) {
    const card = h("div", { className: "card" });
    card.appendChild(h("div", { className: "card-header" }, t("arc_limit_title")));
    const body = h("div", { className: "card-body" });
    body.appendChild(h("p", { style: "color:var(--text-secondary)" }, t("loading")));
    card.appendChild(body);
    container.appendChild(card);

    let cfg;
    try {
        cfg = await API.get(`/api/tuning/arc?host=${currentHost}`);
    } catch (e) {
        cfg = null;
    }
    body.innerHTML = "";
    if (!cfg || cfg.error) {
        body.appendChild(h("p", { style: "color:var(--text-secondary)" }, (cfg && cfg.error) || t("no_data")));
        return;
    }

    const GIB = 1024 * 1024 * 1024;
    const ram = cfg.total_ram_bytes || 0;
    const effMax = cfg.runtime_max || cfg.persistent_max || 0;

    // Current-state grid. ARC size + its fill-% of the limit live here (the
    // ARC-stats card above no longer repeats the size).
    const fillPct = (cfg.current_size != null && effMax) ? (cfg.current_size / effMax * 100) : null;
    const grid = h("div", { className: "grid grid-4" });
    grid.appendChild(makeStatCard(t("arc_total_ram"), ram ? formatBytes(ram) : "?", ""));
    grid.appendChild(makeStatCard(t("arc_current_size"),
        cfg.current_size != null ? formatBytes(cfg.current_size) : "?",
        fillPct != null ? t("arc_fill_of_limit", fillPct.toFixed(0)) : ""));
    grid.appendChild(makeStatCard(t("arc_runtime_limit"),
        cfg.runtime_max ? formatBytes(cfg.runtime_max) : t("arc_default"), ""));
    grid.appendChild(makeStatCard(t("arc_persistent_limit"),
        cfg.persistent_max ? formatBytes(cfg.persistent_max) : t("arc_not_set"), ""));
    body.appendChild(grid);

    body.appendChild(h("p", {
        style: "color:var(--text-secondary);font-size:13px;margin:12px 0 8px"
    }, t("arc_hint")));

    // Input + actions
    const defGib = effMax ? (effMax / GIB) : (ram ? (ram * 0.5 / GIB) : 8);
    const row = h("div", { style: "display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap" });
    const fg = h("div", { className: "form-group", style: "margin:0" });
    fg.appendChild(h("label", {}, t("arc_new_limit_gib")));
    const input = h("input", {
        type: "number", min: "0.0625", step: "0.5",
        value: String(Math.round(defGib * 10) / 10), style: "width:140px"
    });
    fg.appendChild(input);
    row.appendChild(fg);
    const applyBtn = h("button", { className: "btn btn-primary" }, t("arc_apply"));
    const resetBtn = h("button", { className: "btn" }, t("arc_reset"));
    row.appendChild(applyBtn);
    row.appendChild(resetBtn);
    // Min / Recommended / Max reference buttons (fill the input on click).
    const sug = cfg.arc_suggest || {};
    const mkSug = (bytes, labelKey, cls) => {
        if (!bytes) return;
        const gib = Math.round(bytes / GIB * 10) / 10;
        const b = h("button", { className: cls, title: t("arc_suggest_hint") }, t(labelKey, String(gib)));
        b.addEventListener("click", () => { input.value = String(gib); });
        row.appendChild(b);
    };
    mkSug(sug.min, "arc_suggest_min", "btn");
    mkSug(sug.balanced, "arc_suggest_balanced", "btn btn-success");
    mkSug(sug.max, "arc_suggest_max", "btn");
    body.appendChild(row);
    if (sug.min || sug.balanced || sug.max) {
        body.appendChild(h("p", {
            style: "color:var(--text-secondary);font-size:12px;margin:6px 0 0"
        }, t("arc_suggest_hint")));
    }

    const note = h("div", { style: "margin-top:12px" });
    body.appendChild(note);

    function showResult(r) {
        note.innerHTML = "";
        if (!r || !r.success) {
            note.appendChild(h("div", {
                style: "padding:10px;background:rgba(220,53,69,0.08);border:1px solid var(--danger);border-radius:6px;font-size:13px"
            }, (r && r.error) || t("arc_save_failed")));
            return;
        }
        const box = h("div", {
            style: "padding:10px;background:rgba(212,160,23,0.1);border:1px solid var(--warning,#d4a017);border-radius:6px;font-size:13px"
        });
        box.appendChild(h("b", {}, "⟳ " + t("arc_reboot_note")));
        const detail = [
            (r.runtime_applied ? "✓ " : "– ") + t("arc_runtime_state"),
            (r.initramfs_updated ? "✓ " : "⚠ ") + t("arc_initramfs_state"),
        ];
        box.appendChild(h("div", {
            style: "color:var(--text-secondary);font-size:12px;margin-top:6px"
        }, detail.join("   ·   ")));
        note.appendChild(box);
    }

    async function send(payload, confirmMsg) {
        if (confirmMsg && !confirm(confirmMsg)) return;
        applyBtn.setAttribute("disabled", "disabled");
        resetBtn.setAttribute("disabled", "disabled");
        const oldLabel = applyBtn.textContent;
        applyBtn.textContent = t("arc_applying");
        const r = await API.post("/api/tuning/arc", Object.assign({ host: currentHost }, payload));
        applyBtn.removeAttribute("disabled");
        resetBtn.removeAttribute("disabled");
        applyBtn.textContent = oldLabel;
        showResult(r);
        toast(r && r.success ? t("arc_saved") : ((r && r.error) || t("arc_save_failed")),
              r && r.success ? "success" : "error");
    }

    applyBtn.addEventListener("click", () => {
        const gibVal = parseFloat(input.value);
        if (isNaN(gibVal) || gibVal < 0.0625) { toast(t("arc_invalid"), "error"); return; }
        if (ram && gibVal * GIB > ram) { toast(t("arc_over_ram"), "error"); return; }
        const bytes = Math.round(gibVal * GIB);
        send({ arc_max: bytes }, t("arc_apply_confirm", String(Math.round(gibVal * 10) / 10)));
    });
    resetBtn.addEventListener("click", () => {
        send({ arc_max: 0 }, t("arc_reset_confirm"));
    });
}

async function viewHealth() {
    if (!requireHost()) return;
    setContent(loading());

    const [arc, events] = await Promise.all([
        API.get(`/api/health/arc?host=${currentHost}`),
        API.get(`/api/health/events?host=${currentHost}`),
    ]);

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("health_monitoring")),
        h("p", {}, t("health_on", currentHost)),
    ]));

    // ARC effectiveness. Raw cumulative hits/misses aren't actionable on
    // their own -- the hit ratio is the number that matters (high = the cache
    // is doing its job). Size/limit live in the ARC-limit editor below.
    const arcCard = h("div", { className: "card" });
    arcCard.appendChild(h("div", { className: "card-header" }, t("arc_title")));
    const arcBody = h("div", { className: "card-body" });
    if (arc.stdout) {
        const stats = {};
        for (const line of arc.stdout.trim().split("\n")) {
            const parts = line.trim().split(/\s+/);
            if (parts.length >= 3) {
                const n = parseInt(parts[2]);
                if (!isNaN(n)) stats[parts[0]] = n;
            }
        }
        const hits = stats.hits || 0;
        const misses = stats.misses || 0;
        const total = hits + misses;
        const ratio = total > 0 ? (hits / total * 100) : null;

        // Hit ratio is the one ARC value with real good/bad thresholds -> give
        // it a traffic light (>=90 green, >=80 orange, else red). ARC size /
        // fill is shown only in the ZFS-ARC-Limit card below to avoid the
        // duplicate display; raw counters have no good/bad state.
        const statsGrid = h("div", { className: "grid grid-3" });
        statsGrid.appendChild(makeStatCard(t("arc_hit_ratio"),
            ratio != null ? ratio.toFixed(2) + " %" : "—", t("arc_hit_ratio_sub"),
            ampelColor(ratio, 80, 90)));
        statsGrid.appendChild(makeStatCard(t("arc_hits"), hits.toLocaleString(), ""));
        statsGrid.appendChild(makeStatCard(t("arc_misses"), misses.toLocaleString(), ""));
        arcBody.appendChild(statsGrid);
        arcBody.appendChild(h("p", {
            style: "color:var(--text-secondary);font-size:13px;margin-top:10px"
        }, t("arc_hit_ratio_help")));
    } else {
        arcBody.appendChild(h("pre", { className: "output" }, arc.stderr || t("no_arc")));
    }
    arcCard.appendChild(arcBody);
    container.appendChild(arcCard);

    // ARC limit editor (read+act loop: cap the cache that eats RAM).
    // Appends a placeholder card synchronously (picked up by the final
    // setContent below) and fills it in once the config fetch resolves.
    renderArcEditor(container);

    // SMART status (all disks across all pools, grouped by pool)
    const smart = await API.get(`/api/health/smart?host=${currentHost}`);
    const smartCard = h("div", { className: "card" });
    smartCard.appendChild(h("div", { className: "card-header" }, "SMART Status"));
    const smartBody = h("div", { className: "card-body" });
    if (smart.pools && Object.keys(smart.pools).length > 0) {
        let first = true;
        for (const [poolName, disks] of Object.entries(smart.pools)) {
            smartBody.appendChild(h("div", { style: `font-weight:600;margin-bottom:8px;font-size:14px${first ? "" : ";margin-top:16px;padding-top:12px;border-top:1px solid var(--border)"}` }, `Pool: ${poolName}`));
            first = false;
            for (const disk of disks) {
                const ok = disk.status.toLowerCase().includes("passed");
                const failed = disk.status.toLowerCase().includes("failed");
                const badgeCls = ok ? "badge-online" : failed ? "badge-offline" : "badge-stopped";
                smartBody.appendChild(h("div", { style: "display:flex;align-items:center;gap:8px;margin-bottom:6px;padding-left:12px" }, [
                    h("code", { style: "font-size:12px" }, disk.dev),
                    h("span", { style: "font-size:11px;color:var(--text-secondary)" }, `(${disk.id})`),
                    h("span", { className: `badge ${badgeCls}` }, disk.status || t("unknown")),
                ]));
            }
        }
    } else {
        smartBody.appendChild(h("p", { style: "color:var(--text-secondary)" }, smart.stderr || t("no_smart")));
    }
    smartCard.appendChild(smartBody);
    container.appendChild(smartCard);

    // Restore clones cleanup
    const restoreClones = await API.get(`/api/restore/clones?host=${currentHost}`);
    const rcCard = h("div", { className: "card" });
    const rcHeader = h("div", { className: "card-header" });
    rcHeader.appendChild(h("span", {}, t("restore_clones_count", restoreClones.length || 0)));
    if (restoreClones.length > 0) {
        rcHeader.appendChild(h("button", { className: "btn btn-sm btn-danger", onClick: async () => {
            if (!confirm(t("cleanup_confirm", restoreClones.length))) return;
            const r = await API.post("/api/restore/cleanup", { host: currentHost });
            if (r.success) {
                toast(t("cleaned_up", r.destroyed.length), "success");
            } else {
                toast(t("errors_label", r.errors.join(", ")), "error");
            }
            viewHealth();
        }}, t("cleanup_all")));
    }
    rcCard.appendChild(rcHeader);
    const rcBody = h("div", { className: "card-body" });
    if (restoreClones.length > 0) {
        const tbl = h("table");
        const thead = h("thead");
        const thr = h("tr");
        [t("dataset_label"), t("mountpoint"), t("used"), t("created")].forEach(txt => thr.appendChild(h("th", {}, txt)));
        thead.appendChild(thr);
        tbl.appendChild(thead);
        const tbd = h("tbody");
        for (const rc of restoreClones) {
            const tr = h("tr");
            tr.appendChild(h("td", { style: "font-family:monospace;font-size:12px" }, rc.name));
            tr.appendChild(h("td", { style: "font-family:monospace;font-size:12px" }, rc.mountpoint));
            tr.appendChild(h("td", {}, rc.used));
            tr.appendChild(h("td", { style: "font-size:12px" }, rc.creation));
            tbd.appendChild(tr);
        }
        tbl.appendChild(tbd);
        rcBody.appendChild(tbl);
    } else {
        rcBody.appendChild(h("div", { className: "empty-state" }, t("no_restore_clones")));
    }
    rcCard.appendChild(rcBody);
    container.appendChild(rcCard);

    // Zvol Restore sessions (VM volumes)
    const zvolActive = await API.get(`/api/restore/zvol/active?host=${currentHost}`);
    const zCard = h("div", { className: "card" });
    const zHeader = h("div", { className: "card-header", style: "display:flex;justify-content:space-between;align-items:center" });
    const zTotal = zvolActive.total || 0;
    zHeader.appendChild(h("span", {}, `${t("zvol_restore_sessions") || "VM Zvol Restore"} (${zTotal})`));
    if (zTotal > 0) {
        zHeader.appendChild(h("button", { className: "btn btn-sm btn-danger", onClick: async () => {
            if (!confirm(t("zvol_cleanup_confirm") || "Clean up all zvol restore sessions? This will unmount all partitions and remove kpartx mappings.")) return;
            const r = await API.post("/api/restore/zvol/cleanup", { host: currentHost });
            if (r.success) {
                toast(`${t("cleaned_up_zvol") || "Cleaned up"}: ${r.total_cleaned} items`, "success");
            }
            viewHealth();
        }}, t("cleanup_all") || "Clean up all"));
    }
    zCard.appendChild(zHeader);
    const zBody = h("div", { className: "card-body" });

    if (zTotal === 0) {
        zBody.appendChild(h("div", { className: "empty-state" }, t("no_zvol_sessions") || "No active zvol restore sessions"));
    } else {
        // Mounted partitions
        if (zvolActive.mounts && zvolActive.mounts.length > 0) {
            zBody.appendChild(h("div", { style: "font-weight:600;margin-bottom:8px" }, `${t("mounted_partitions") || "Mounted Partitions"} (${zvolActive.mounts.length})`));
            const mTbl = h("table");
            const mThead = h("thead", {}, h("tr", {}, [
                h("th", {}, t("device") || "Device"),
                h("th", {}, t("mountpoint") || "Mountpoint"),
                h("th", {}, t("type") || "Type"),
                h("th", {}, t("actions") || "Actions"),
            ]));
            mTbl.appendChild(mThead);
            const mTbody = h("tbody");
            for (const m of zvolActive.mounts) {
                const tr = h("tr");
                tr.appendChild(h("td", { style: "font-family:monospace;font-size:12px" }, m.device));
                tr.appendChild(h("td", { style: "font-family:monospace;font-size:12px" }, m.mount_path));
                tr.appendChild(h("td", {}, m.fstype || "?"));
                const actTd = h("td");
                actTd.appendChild(h("button", { className: "btn btn-sm btn-warning", onClick: async () => {
                    await API.post("/api/restore/zvol/unmount", { host: currentHost, mount_path: m.mount_path, zvol_dev: "" });
                    toast(t("unmounted") || "Unmounted", "success");
                    viewHealth();
                }}, t("unmount") || "Unmount"));
                tr.appendChild(actTd);
                mTbody.appendChild(tr);
            }
            mTbl.appendChild(mTbody);
            zBody.appendChild(mTbl);
        }

        // Device mapper entries
        if (zvolActive.mappings && zvolActive.mappings.length > 0) {
            zBody.appendChild(h("div", { style: "font-weight:600;margin-bottom:8px;margin-top:16px" }, `${t("kpartx_mappings") || "kpartx Mappings"} (${zvolActive.mappings.length})`));
            const dmList = h("div", { style: "font-family:monospace;font-size:12px;color:var(--text-secondary)" });
            for (const dm of zvolActive.mappings) {
                dmList.appendChild(h("div", { style: "padding:2px 0" }, `/dev/mapper/${dm}`));
            }
            zBody.appendChild(dmList);
        }

        // snapdev=visible volumes
        if (zvolActive.snapdev_visible && zvolActive.snapdev_visible.length > 0) {
            zBody.appendChild(h("div", { style: "font-weight:600;margin-bottom:8px;margin-top:16px;color:var(--warning)" }, `${t("snapdev_visible") || "snapdev=visible"} (${zvolActive.snapdev_visible.length})`));
            const sdList = h("div", { style: "font-family:monospace;font-size:12px" });
            for (const ds of zvolActive.snapdev_visible) {
                sdList.appendChild(h("div", { style: "padding:2px 0;color:var(--warning)" }, ds));
            }
            zBody.appendChild(sdList);
        }
    }

    zCard.appendChild(zBody);
    container.appendChild(zCard);

    // Scheduled Tasks (AI reports)
    try {
        const schedResp = await API.get("/api/ai/schedules");
        const schedList = (schedResp && schedResp.schedules) || [];
        const active = schedList.filter(s => s.enabled);

        const stCard = h("div", { className: "card" });
        stCard.appendChild(h("div", { className: "card-header" }, [
            h("span", {}, t("scheduled_tasks")),
            h("span", { className: "badge badge-online" }, String(active.length)),
        ]));
        const stBody = h("div", { className: "card-body" });

        if (active.length === 0) {
            stBody.appendChild(h("p", { style: "color:var(--text-secondary);margin:0" }, t("no_scheduled_tasks")));
        } else {
            const tbl = h("table");
            const thead = h("thead");
            thead.innerHTML = `<tr>
                <th>${escapeHtml(t("sched_host"))}</th>
                <th>${escapeHtml(t("sched_interval"))}</th>
                <th>${escapeHtml(t("sched_next_run"))}</th>
                <th>${escapeHtml(t("sched_last_run"))}</th>
                <th>${escapeHtml(t("sched_status"))}</th>
            </tr>`;
            tbl.appendChild(thead);
            const tbody = h("tbody");
            const weekdays = t("ai_weekdays").split(",");
            for (const s of active) {
                let intervalText = s.interval === "weekly"
                    ? `${t("ai_schedule_weekly")} (${weekdays[s.weekday] || "?"}, ${String(s.hour).padStart(2, "0")}:00)`
                    : `${t("ai_schedule_daily")} (${String(s.hour).padStart(2, "0")}:00)`;
                const label = s.host === null || s.host === undefined
                    ? t("sched_all_hosts")
                    : s.host;
                const tr = h("tr");
                tr.innerHTML = `
                    <td><code style="font-size:12px">${escapeHtml(label)}</code></td>
                    <td>${escapeHtml(intervalText)}</td>
                    <td>${escapeHtml(s.next_run || "—")}</td>
                    <td style="color:var(--text-secondary)">${escapeHtml(s.last_run || t("sched_never"))}</td>
                    <td><span class="badge badge-online">${escapeHtml(t("enabled"))}</span></td>
                `;
                tbody.appendChild(tr);
            }
            tbl.appendChild(tbody);
            stBody.appendChild(tbl);
        }
        stCard.appendChild(stBody);
        container.appendChild(stCard);
    } catch (e) {
        // Silently ignore if schedules endpoint unavailable
    }

    // Events (am Ende)
    const evCard = h("div", { className: "card" });
    evCard.appendChild(h("div", { className: "card-header" }, t("recent_events")));
    evCard.appendChild(h("div", { className: "card-body" }, [
        h("pre", { className: "output" }, events.stdout || events.stderr || t("no_events")),
    ]));
    container.appendChild(evCard);

    setContent(container);
}

// Seconds -> short human age ("5m", "3h 20m", "2d 4h"), matching the wording
// snapshot_analysis.format_age produces on the Python side.
function _formatAge(seconds) {
    const s = Math.max(0, parseInt(seconds) || 0);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

function formatBytes(bytes) {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

// -- Metrics (historical pool trends) --------------------------------------
function _svgLineChart(points, opts = {}) {
    // points: [{x: number, y: number}, ...]  — x is epoch, y is value.
    // Theme-aware: panel/grid/axis colours come from CSS variables so the
    // chart blends into the dark cards; the series colour is passed explicitly.
    const w = opts.width || 760;
    const hgt = opts.height || 170;
    const pad = { l: 42, r: 12, t: 12, b: 24 };
    const empty = () => `<div class="muted" style="padding:24px;text-align:center;background:var(--bg-primary);border:1px solid var(--border);border-radius:6px">${t("metrics_no_data")}</div>`;
    if (!points || points.length === 0) return empty();
    const xs = points.map(p => p.x);
    const ys = points.map(p => p.y).filter(v => v != null && !isNaN(v));
    if (ys.length === 0) return empty();
    const xmin = Math.min(...xs), xmax = Math.max(...xs);
    let ymin = Math.min(...ys), ymax = Math.max(...ys);
    if (ymin === ymax) { ymin -= 1; ymax += 1; }
    if (opts.yZero) ymin = 0;
    if (opts.yMax != null) ymax = Math.max(ymax, opts.yMax);
    else ymax += (ymax - ymin) * 0.08;   // headroom so the line isn't glued to the top
    const xRange = xmax - xmin || 1;
    const yRange = ymax - ymin || 1;
    const plotW = w - pad.l - pad.r;
    const plotH = hgt - pad.t - pad.b;
    const px = x => pad.l + ((x - xmin) / xRange) * plotW;
    const py = y => pad.t + plotH - ((y - ymin) / yRange) * plotH;
    const valid = points.filter(p => p.y != null && !isNaN(p.y));
    const linePath = valid
        .map((p, i) => (i === 0 ? "M" : "L") + px(p.x).toFixed(1) + "," + py(p.y).toFixed(1))
        .join(" ");
    // Area fill: close the line down to the baseline and back.
    const areaPath = linePath +
        ` L${px(valid[valid.length - 1].x).toFixed(1)},${py(ymin).toFixed(1)}` +
        ` L${px(valid[0].x).toFixed(1)},${py(ymin).toFixed(1)} Z`;
    // Y axis ticks (5 steps), subtle dashed grid.
    let yTicks = "";
    for (let i = 0; i <= 4; i++) {
        const v = ymin + (yRange * i / 4);
        const yp = py(v).toFixed(1);
        const label = opts.yFmt ? opts.yFmt(v) : v.toFixed(1);
        yTicks += `<line x1="${pad.l}" y1="${yp}" x2="${w - pad.r}" y2="${yp}" style="stroke:var(--border)" stroke-width="1" stroke-dasharray="2 3"/>`;
        yTicks += `<text x="${pad.l - 6}" y="${(parseFloat(yp) + 3).toFixed(1)}" text-anchor="end" font-size="10" style="fill:var(--text-secondary)">${label}</text>`;
    }
    // X axis ticks (start/end timestamps).
    const fmtTs = ts => {
        const d = new Date(ts * 1000);
        return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    };
    const xTicks =
        `<text x="${pad.l}" y="${hgt - 7}" font-size="10" style="fill:var(--text-secondary)">${fmtTs(xmin)}</text>` +
        `<text x="${w - pad.r}" y="${hgt - 7}" font-size="10" style="fill:var(--text-secondary)" text-anchor="end">${fmtTs(xmax)}</text>`;
    const color = opts.color || "#58a6ff";
    const gid = "mg" + Math.random().toString(36).slice(2, 9);
    const last = valid[valid.length - 1];
    const dot = `<circle cx="${px(last.x).toFixed(1)}" cy="${py(last.y).toFixed(1)}" r="3" fill="${color}"/>`;
    return `<svg viewBox="0 0 ${w} ${hgt}" style="width:100%;height:${hgt}px;background:var(--bg-primary);border:1px solid var(--border);border-radius:6px">
        <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${color}" stop-opacity="0.25"/>
            <stop offset="100%" stop-color="${color}" stop-opacity="0"/>
        </linearGradient></defs>
        ${yTicks}
        <path d="${areaPath}" fill="url(#${gid})" stroke="none"/>
        <path d="${linePath}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        ${dot}
        ${xTicks}
    </svg>`;
}

async function viewMetrics() {
    if (!requireHost()) { setContent(`<div class="card"><h2>${t("nav_metrics")}</h2><p>${t("select_host_first")}</p></div>`); return; }
    setContent(loading());
    const hours = parseInt(sessionStorage.getItem("metrics_hours") || "24", 10);
    const [summary, poolsInfo] = await Promise.all([
        API.get(`/api/metrics/summary?host=${encodeURIComponent(currentHost)}`),
        API.get(`/api/metrics/pools?host=${encodeURIComponent(currentHost)}`),
    ]);
    const pools = poolsInfo.pools || [];

    const container = document.createElement("div");
    container.appendChild(h("h2", {}, t("nav_metrics")));

    // Summary + controls
    const top = h("div", { className: "card" });
    const lastTs = summary.newest ? new Date(summary.newest * 1000).toLocaleString() : "—";
    const oldTs = summary.oldest ? new Date(summary.oldest * 1000).toLocaleString() : "—";
    const intervalMin = Math.round((summary.interval_seconds || 900) / 60);
    top.innerHTML = `
        <div class="card-body">
            <div class="grid grid-4" style="gap:12px;margin-bottom:14px">
                <div class="stat-card"><div class="stat-label">${t("metrics_samples")}</div><div class="stat-value">${(summary.samples || 0).toLocaleString()}</div></div>
                <div class="stat-card"><div class="stat-label">${t("metrics_pools")}</div><div class="stat-value">${summary.pools || 0}</div></div>
                <div class="stat-card"><div class="stat-label">${t("metrics_interval")}</div><div class="stat-value">${intervalMin} min</div></div>
                <div class="stat-card"><div class="stat-label">${t("metrics_newest")}</div><div class="stat-value" style="font-size:15px;line-height:1.5">${lastTs}</div></div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <label style="margin:0;color:var(--text-secondary);font-weight:600;font-size:13px">${t("metrics_range")}:</label>
                <select id="m-range" class="form-control" style="width:auto">
                    <option value="6">6 h</option>
                    <option value="24" selected>24 h</option>
                    <option value="168">7 d</option>
                    <option value="720">30 d</option>
                    <option value="2160">90 d</option>
                </select>
                <button class="btn btn-sm" id="m-refresh">${t("refresh")}</button>
                <button class="btn btn-sm" id="m-sample-now">${t("metrics_sample_now")}</button>
                <span class="muted" style="margin-left:auto;font-size:12px">${t("metrics_oldest")}: ${oldTs}</span>
            </div>
        </div>
    `;
    container.appendChild(top);

    if (pools.length === 0) {
        container.appendChild(h("div", { className: "card" }, [
            h("p", {}, t("metrics_no_samples_yet")),
        ]));
        setContent(container);
        document.getElementById("m-sample-now").onclick = async () => {
            try {
                const r = await API.post("/api/metrics/sample-now", { host: currentHost });
                if (r.success) { toast(`${r.pools_sampled} pools sampled`, "success"); viewMetrics(); }
                else { toast(r.error || "Error", "error"); }
            } catch (e) { toast(e.message, "error"); }
        };
        document.getElementById("m-refresh").onclick = () => viewMetrics();
        return;
    }

    // Fetch all pool series for this range
    for (const pool of pools) {
        const series = await API.get(`/api/metrics/series?host=${encodeURIComponent(currentHost)}&pool=${encodeURIComponent(pool)}&hours=${hours}`);
        const data = (series.data || []);
        const card = h("div", { className: "card" });
        card.appendChild(h("div", { className: "card-header" }, [
            h("span", {}, pool),
            h("span", { className: "badge badge-online", style: "font-weight:600" },
                `${data.length} ${t("metrics_samples")}`),
        ]));

        // Three charts: capacity%, fragmentation%, alloc GB
        const capPts = data.map(d => ({ x: d.timestamp, y: d.cap_pct }));
        const fragPts = data.map(d => ({ x: d.timestamp, y: d.frag_pct }));
        const allocPts = data.map(d => ({ x: d.timestamp, y: d.alloc_bytes != null ? d.alloc_bytes / (1024 ** 3) : null }));
        const latest = data[data.length - 1] || {};

        // One panel = label + prominent current value (traffic-light where it
        // means something) + the chart + an optional hint.
        const panel = (label, curValue, curStyle, svgHtml, hintHtml) => {
            const box = h("div", { style: "min-width:0" });
            box.appendChild(h("div", { className: "stat-label", style: "margin-bottom:2px" }, label));
            box.appendChild(h("div", { style: "font-size:20px;font-weight:700;margin-bottom:6px;" + (curStyle || "") }, curValue));
            const chartWrap = document.createElement("div");
            chartWrap.innerHTML = svgHtml;
            box.appendChild(chartWrap);
            if (hintHtml) {
                const hintEl = h("div", { className: "muted", style: "font-size:11px;margin-top:6px;line-height:1.4" });
                hintEl.innerHTML = hintHtml;
                box.appendChild(hintEl);
            }
            return box;
        };

        const grid = h("div", { style: "display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;padding:16px" });
        // Capacity: lower is better -> traffic light (green <=70, orange <=85, red above)
        grid.appendChild(panel(
            t("metrics_capacity") + " (%)",
            latest.cap_pct != null ? latest.cap_pct.toFixed(1) + "%" : "—",
            ampelColor(latest.cap_pct, 85, 70, false),
            _svgLineChart(capPts, { yZero: true, yMax: 100, color: "#58a6ff", yFmt: v => v.toFixed(0) + "%" }),
            "",
        ));
        // Fragmentation: informational only (harmless on SSD/NVMe) -> no colour
        grid.appendChild(panel(
            t("metrics_frag") + " (%)",
            latest.frag_pct != null ? latest.frag_pct.toFixed(1) + "%" : "—", "",
            _svgLineChart(fragPts, { yZero: true, color: "#e3b341", yFmt: v => v.toFixed(0) + "%" }),
            escapeHtml(t("metrics_frag_hint")),
        ));
        grid.appendChild(panel(
            t("metrics_alloc") + " (GB)",
            latest.alloc_bytes != null ? formatBytes(latest.alloc_bytes) : "—", "",
            _svgLineChart(allocPts, { yZero: true, color: "#3fb950", yFmt: v => v.toFixed(1) }),
            "",
        ));
        card.appendChild(grid);
        container.appendChild(card);
    }

    await renderDisksCard(container, hours);

    setContent(container);
    const rangeSel = document.getElementById("m-range");
    rangeSel.value = String(hours);
    rangeSel.onchange = () => { sessionStorage.setItem("metrics_hours", rangeSel.value); viewMetrics(); };
    document.getElementById("m-refresh").onclick = () => viewMetrics();
    document.getElementById("m-sample-now").onclick = async () => {
        try {
            const r = await API.post("/api/metrics/sample-now", { host: currentHost });
            if (r.success) { toast(`${r.pools_sampled} pools sampled`, "success"); viewMetrics(); }
            else { toast(r.error || "Error", "error"); }
        } catch (e) { toast(e.message, "error"); }
    };
}


// -- Disks (SMART) ---------------------------------------------------------
// Temperature thresholds differ by media: HDDs run cooler and age faster when
// hot (warn 45 / crit 55), SSD/NVMe tolerate more (warn 60 / crit 70).
function _diskTempColor(temp, type) {
    if (temp == null || isNaN(temp)) return "";
    const hdd = type === "hdd";
    const warn = hdd ? 45 : 60, crit = hdd ? 55 : 70;
    if (temp >= crit) return "color:var(--danger)";
    if (temp >= warn) return "color:var(--warning)";
    return "color:var(--success)";
}
// Any reallocated/pending sector is a concern; pending sectors are the more
// urgent (unreadable, awaiting reallocation) so they go red immediately.
function _sectorColor(v, critical) {
    if (v == null) return "";
    if (v > 0) return critical ? "color:var(--danger)" : "color:var(--warning)";
    return "color:var(--success)";
}
function _formatHours(hrs) {
    if (hrs == null || isNaN(hrs)) return "—";
    if (hrs < 48) return `${hrs} ${t("dur_h")}`;
    const days = Math.round(hrs / 24);
    if (days < 365) return `${days} ${t("dur_d")}`;
    const years = Math.floor(days / 365);
    const months = Math.round((days % 365) / 30.44);
    return months > 0
        ? `${years} ${t("dur_y")} ${months} ${t("dur_mo")}`
        : `${years} ${t("dur_y")}`;
}
// Exact power-on for the tooltip: "11380 h · 474 d".
function _powerOnTitle(hrs) {
    if (hrs == null || isNaN(hrs)) return "";
    return `${hrs.toLocaleString()} ${t("dur_h")} · ${Math.round(hrs / 24).toLocaleString()} ${t("dur_d")}`;
}

async function renderDisksCard(container, hours) {
    let resp;
    try {
        resp = await API.get("/api/metrics/disks?host=" + encodeURIComponent(currentHost));
    } catch (e) { return; }   // metrics are best-effort — never break the page
    const disks = (resp && resp.disks) || [];

    const card = h("div", { className: "card" });
    card.appendChild(h("div", { className: "card-header" }, [
        h("span", {}, t("disks_title")),
        disks.length
            ? h("span", { className: "badge badge-online", style: "font-weight:600" }, `${disks.length} ${t("disks_count")}`)
            : h("span", {}),
    ]));

    if (!disks.length) {
        // No stored samples yet — is smartmontools even installed?
        const body = h("div", { style: "padding:16px" });
        let installed = true;
        try {
            const st = await API.get("/api/smart/status?host=" + encodeURIComponent(currentHost));
            installed = !!(st && st.installed);
        } catch (e) { installed = true; }
        if (!installed) {
            body.appendChild(h("p", { style: "color:var(--text-secondary)" }, t("smart_not_installed")));
            const btn = h("button", { className: "btn btn-primary btn-sm" }, t("smart_install_btn"));
            const status = h("span", { style: "margin-left:10px;font-size:12px;color:var(--text-secondary)" });
            btn.onclick = async () => {
                if (!confirm(t("smart_install_confirm"))) return;
                btn.disabled = true; status.textContent = t("smart_installing");
                try {
                    const r = await API.post("/api/smart/install?host=" + encodeURIComponent(currentHost), {});
                    if (r.success) { toast(r.already ? t("smart_install_already") : t("smart_install_ok"), "success"); viewMetrics(); }
                    else { btn.disabled = false; status.textContent = ""; toast(t("smart_install_failed") + " " + ((r.stderr || "").trim().slice(0, 200)), "error"); }
                } catch (e) { btn.disabled = false; status.textContent = ""; toast(t("smart_install_failed") + " " + (e.message || ""), "error"); }
            };
            body.appendChild(h("div", { style: "margin-top:10px" }, [btn, status]));
        } else {
            body.appendChild(h("p", { className: "muted" }, t("disks_no_samples")));
        }
        card.appendChild(body);
        container.appendChild(card);
        return;
    }

    // Fetch every disk's series for this range in one call, group by physical
    // disk (device + serial): a replacement that inherits "sda" must not get
    // the old drive's curve.
    const diskKey = r => r.device + "|" + (r.serial || "");
    const seriesByDev = {};
    try {
        const s = await API.get(`/api/metrics/disk-series?host=${encodeURIComponent(currentHost)}&hours=${hours}`);
        (s.data || []).forEach(row => { (seriesByDev[diskKey(row)] = seriesByDev[diskKey(row)] || []).push(row); });
    } catch (e) { /* charts are optional */ }

    const grid = h("div", { style: "display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;padding:16px" });
    disks.forEach(d => {
        const box = h("div", { style: "min-width:0;border:1px solid var(--border);border-radius:8px;padding:12px;background:var(--bg-card)" });

        const typeLabel = { hdd: "HDD", ssd: "SSD", nvme: "NVMe" }[d.type] || "Disk";
        const hp = d.health_passed;
        const healthBadge = hp == null
            ? h("span", { className: "badge badge-stopped" }, "SMART ?")
            : h("span", { className: hp ? "badge badge-online" : "badge badge-danger" }, hp ? t("disk_health_passed") : t("disk_health_failed"));
        box.appendChild(h("div", { style: "display:flex;align-items:center;gap:8px;margin-bottom:2px;flex-wrap:wrap" }, [
            h("span", { style: "font-weight:700" }, d.device),
            h("span", { className: "badge badge-stopped", style: "font-weight:600" }, typeLabel),
            healthBadge,
        ]));
        if (d.model) box.appendChild(h("div", { className: "muted", style: "font-size:11px;margin-bottom:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" }, d.model));

        // A disk that was not in the host's latest sample: pulled, replaced,
        // or simply not answering. Say so, and offer to drop its history --
        // only its own rows up to its last sighting.
        if (d.stale) {
            const forget = h("button", { className: "btn btn-sm btn-danger", style: "margin-left:auto" }, t("disk_forget"));
            forget.onclick = async () => {
                if (!confirm(t("disk_forget_confirm", d.device, d.model || d.serial || ""))) return;
                forget.disabled = true;
                try {
                    const r = await API.post("/api/metrics/disks/forget",
                        { host: currentHost, device: d.device, serial: d.serial || "", before: d.timestamp });
                    if (r.success) { toast(t("disk_forgotten", r.deleted), "success"); viewMetrics(); }
                    else { forget.disabled = false; toast(t("disk_forget_failed", r.error || t("error")), "error"); }
                } catch (e) { forget.disabled = false; toast(t("disk_forget_failed", e.message || ""), "error"); }
            };
            box.appendChild(h("div", { style: "display:flex;align-items:center;gap:8px;margin:2px 0 8px;flex-wrap:wrap" }, [
                h("span", { className: "badge badge-warning" }, t("disk_stale")),
                h("span", { className: "muted", style: "font-size:11px" },
                  t("disk_stale_since", new Date(d.timestamp * 1000).toLocaleString())),
                forget,
            ]));
        }

        box.appendChild(h("div", { className: "stat-label" }, t("disk_temp")));
        box.appendChild(h("div", { style: "font-size:22px;font-weight:700;margin-bottom:6px;" + _diskTempColor(d.temp_c, d.type) },
            d.temp_c != null ? `${d.temp_c.toFixed(0)} °C` : "—"));

        const pts = (seriesByDev[diskKey(d)] || []).map(r => ({ x: r.timestamp, y: r.temp_c }));
        const chartWrap = document.createElement("div");
        chartWrap.innerHTML = _svgLineChart(pts, { yZero: false, color: "#58a6ff", height: 120, yFmt: v => v.toFixed(0) + "°" });
        box.appendChild(chartWrap);

        const stat = (label, value, style, title) => h("div", title ? { title } : {}, [
            h("div", { className: "stat-label", style: "font-size:10px" }, label),
            h("div", { style: "font-weight:600;font-size:13px;" + (style || "") }, value),
        ]);
        // Show only the indicators that apply to this disk type: wear is an
        // SSD/NVMe concept; reallocated/pending sectors are HDD attributes.
        // Power-on is always shown. Any attribute the drive actually reports
        // (value present) is shown even if unusual for its type.
        const stats = [];
        if (d.wear_pct != null)
            stats.push(stat(t("disk_wear"), d.wear_pct + "%", ampelColor(d.wear_pct, 80, 50, false)));
        if (d.realloc_sectors != null)
            stats.push(stat(t("disk_realloc"), String(d.realloc_sectors), _sectorColor(d.realloc_sectors, false)));
        if (d.pending_sectors != null)
            stats.push(stat(t("disk_pending"), String(d.pending_sectors), _sectorColor(d.pending_sectors, true)));
        stats.push(stat(t("disk_power_on"), _formatHours(d.power_on_hours), "", _powerOnTitle(d.power_on_hours)));
        box.appendChild(h("div", { style: `display:grid;grid-template-columns:repeat(${stats.length},1fr);gap:8px;margin-top:8px` }, stats));

        grid.appendChild(box);
    });
    card.appendChild(grid);
    container.appendChild(card);
}


// -- Audit Log -------------------------------------------------------------
function _auditFmt(ts) { return new Date(ts * 1000).toLocaleString(); }

async function viewAudit() {
    setContent(loading());
    const filter = {
        action: sessionStorage.getItem("audit_action") || "",
        user: sessionStorage.getItem("audit_user") || "",
        only_failures: sessionStorage.getItem("audit_failures") === "1",
        // Host filter is opt-in (default OFF). Many entries (login, logout,
        // host.add, config.*, cache.*) are logged with host="" and would
        // otherwise be invisible when a host is selected.
        host_filter: sessionStorage.getItem("audit_host_filter") === "1",
        limit: 200,
        offset: 0,
    };
    const params = new URLSearchParams();
    if (filter.action) params.set("action", filter.action);
    if (filter.user) params.set("user", filter.user);
    if (filter.only_failures) params.set("only_failures", "1");
    if (filter.host_filter && currentHost) params.set("host", currentHost);
    params.set("limit", String(filter.limit));

    const data = await API.get("/api/audit?" + params.toString());
    const entries = data.entries || [];

    const container = document.createElement("div");
    container.appendChild(h("h2", {}, t("nav_audit")));

    const filterCard = h("div", { className: "card" });
    const actionOpts = ['<option value="">' + t("audit_all_actions") + '</option>']
        .concat((data.actions || []).map(a => `<option value="${a}"${a === filter.action ? " selected" : ""}>${a}</option>`))
        .join("");
    filterCard.innerHTML = `
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <label>${t("audit_action")}:</label>
            <select id="a-action">${actionOpts}</select>
            <label>${t("audit_user")}:</label>
            <input id="a-user" type="text" value="${filter.user.replace(/"/g, "&quot;")}" style="width:140px" placeholder="admin"/>
            <label><input id="a-failures" type="checkbox"${filter.only_failures ? " checked" : ""}/> ${t("audit_only_failures")}</label>
            ${currentHost ? `<label><input id="a-host-filter" type="checkbox"${filter.host_filter ? " checked" : ""}/> ${t("audit_current_host")}: ${currentHost}</label>` : ""}
            <button class="btn btn-sm" id="a-apply">${t("audit_apply")}</button>
            <button class="btn btn-sm" id="a-reset">${t("audit_reset")}</button>
            <span class="muted" style="margin-left:auto">${entries.length} / ${data.total} ${t("audit_entries")}</span>
        </div>
    `;
    container.appendChild(filterCard);

    const listCard = h("div", { className: "card" });
    if (entries.length === 0) {
        listCard.innerHTML = `<p>${t("audit_no_entries")}</p>`;
    } else {
        let html = `<table><thead><tr>
            <th>${t("audit_time")}</th>
            <th>${t("audit_user")}</th>
            <th>${t("audit_ip")}</th>
            <th>${t("audit_host")}</th>
            <th>${t("audit_action")}</th>
            <th>${t("audit_target")}</th>
            <th>${t("audit_status")}</th>
            <th>${t("audit_details")}</th>
        </tr></thead><tbody>`;
        for (const e of entries) {
            const statusBadgeHtml = e.success
                ? `<span class="badge badge-online">OK</span>`
                : `<span class="badge badge-offline">FAIL</span>`;
            const det = (e.details || "").length > 80
                ? (e.details.substring(0, 80) + "…")
                : (e.details || "");
            html += `<tr>
                <td>${_auditFmt(e.timestamp)}</td>
                <td>${escapeHtml(e.user || "—")}</td>
                <td style="font-family:monospace;font-size:0.85em">${escapeHtml(e.ip || "—")}</td>
                <td style="font-family:monospace;font-size:0.85em">${escapeHtml(e.host || "—")}</td>
                <td><code style="font-size:0.85em">${escapeHtml(e.action || "")}</code></td>
                <td style="font-family:monospace;font-size:0.85em">${escapeHtml(e.target || "")}</td>
                <td>${statusBadgeHtml}</td>
                <td style="font-size:0.85em;color:#666" title="${escapeHtml(e.details || "")}">${escapeHtml(det)}</td>
            </tr>`;
        }
        html += "</tbody></table>";
        listCard.innerHTML = html;
    }
    container.appendChild(listCard);

    setContent(container);

    document.getElementById("a-apply").onclick = () => {
        sessionStorage.setItem("audit_action", document.getElementById("a-action").value);
        sessionStorage.setItem("audit_user", document.getElementById("a-user").value);
        sessionStorage.setItem("audit_failures", document.getElementById("a-failures").checked ? "1" : "0");
        const hf = document.getElementById("a-host-filter");
        sessionStorage.setItem("audit_host_filter", (hf && hf.checked) ? "1" : "0");
        viewAudit();
    };
    document.getElementById("a-reset").onclick = () => {
        sessionStorage.removeItem("audit_action");
        sessionStorage.removeItem("audit_user");
        sessionStorage.removeItem("audit_failures");
        sessionStorage.removeItem("audit_host_filter");
        viewAudit();
    };
}


// -- Replication (bashclub-zsync) -----------------------------------------
// ---------------------------------------------------------------------------
// Miyagi(c) by sysops (https://sysops.de) -- the pull backup host: setup,
// operation, and the cycle card that reads the last run from the source.
// The script is sysops' and is fetched from upstream on the backup host; this
// view only does the handwork around it.
// ---------------------------------------------------------------------------

const MIYAGI_URL = "https://sysops.de";

function _miyTs(ts) {
    return ts ? new Date(ts * 1000).toLocaleString() : "—";
}

function _miyAgo(ts) {
    if (!ts) return "";
    return _formatAge(Math.max(0, Math.round(Date.now() / 1000 - ts)));
}

function _cycleBadge(status) {
    const cls = { ok: "badge-success", warn: "badge-warning", failed: "badge-danger",
                  missed: "badge-danger", pending: "badge-stopped", none: "badge-stopped" };
    const s = cls[status] ? status : "none";
    return h("span", { className: "badge " + cls[s], style: "font-weight:700" }, t("cyc_status_" + s));
}

// One local-check state as a small pill: 0 ok, 1 warn, 2 crit, else unknown.
function _cycleChip(state, label, title) {
    const cls = state === 0 ? "badge-success" : state === 1 ? "badge-warning"
        : state === 2 ? "badge-danger" : "badge-stopped";
    return h("span", { className: "badge " + cls, title: title || "",
                       style: "margin:0 6px 4px 0;font-weight:600" }, label);
}

const SYSOPS_LOGO = "/static/img/sysops-logo.png";

// The credit line with a button to sysops on the right. The logo is sysops'
// own file; where it is not present the button simply shows the name.
function _miyagiCredit() {
    const logo = h("img", { src: SYSOPS_LOGO, alt: "sysops", className: "sysops-btn-logo" });
    const name = h("span", {}, "sysops.de");
    logo.addEventListener("error", () => logo.remove());
    logo.addEventListener("load", () => name.remove());     // the logo is the name
    const btn = h("a", { className: "sysops-btn", href: MIYAGI_URL, target: "_blank",
                         rel: "noopener noreferrer", title: t("miy_sysops_btn"),
                         "aria-label": t("miy_sysops_btn") },
        [logo, name]);
    return h("div", { className: "sysops-credit" }, [
        h("p", { className: "muted", style: "margin:0;font-size:13px" }, t("miy_credit")),
        btn,
    ]);
}

// The last run of a pull setup as the source knows it. Returns null when the
// source has no such run and nothing is configured -- the card then stays away.
function _cycleCard(data, opts = {}) {
    if (!data) return null;
    const cfg = data.config || {};
    const cyc = data.cycle;
    const wanted = cfg.monitor || (cfg.wake || {}).enabled;
    if (!data.readable && !wanted) return null;
    if (data.readable && (!cyc || cyc.status === "none") && !wanted && !opts.always) return null;

    const card = h("div", { className: "card", style: "margin-bottom:16px" });
    const head = h("div", { className: "card-header" }, [
        h("span", {}, t("cyc_title")),
        data.readable && cyc ? _cycleBadge(cyc.status) : h("span", { className: "badge badge-stopped" }, t("cyc_unreadable")),
    ]);
    card.appendChild(head);
    const body = h("div", { className: "card-body", style: "font-size:13px" });
    card.appendChild(body);

    if (!data.readable || !cyc) {
        body.appendChild(h("p", { className: "muted", style: "margin:0" }, t("cyc_unreadable_hint")));
        return card;
    }

    const facts = h("div", { style: "display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin-bottom:10px" });
    const fact = (label, value) => {
        facts.appendChild(h("span", { className: "muted" }, label));
        facts.appendChild(h("span", {}, value));
    };
    fact(t("cyc_partner"), cyc.partner || "—");
    fact(t("cyc_last_run"), cyc.last_run ? `${_miyTs(cyc.last_run)} (${t("cyc_ago", _miyAgo(cyc.last_run))})` : t("cyc_never"));
    if (cyc.shutdown) fact(t("cyc_shutdown"), _miyTs(cyc.shutdown.ts));
    if (data.last_wake) fact(t("cyc_last_wake"), _miyTs(data.last_wake));
    if (data.next_wake) fact(t("cyc_next_wake"), _miyTs(data.next_wake));
    fact(t("cyc_limit"), t("cyc_limit_hours", String(cyc.max_age_hours)) +
        (cfg.monitor ? "" : " · " + t("cyc_not_monitored")));
    body.appendChild(facts);

    if ((cyc.problems || []).length) {
        const ul = h("ul", { style: "margin:0 0 10px 18px;padding:0;color:var(--danger)" });
        cyc.problems.forEach(p => ul.appendChild(h("li", {}, t("cyc_problem_" + p))));
        body.appendChild(ul);
    }
    if (cyc.spool_dir === "missing" || cyc.spool_dir === "not_a_dir") {
        body.appendChild(h("p", { style: "color:var(--warning);margin:0 0 10px 0" }, t("cyc_spool_" + cyc.spool_dir)));
    }

    const section = (title, ts, children) => {
        const box = h("div", { style: "margin-bottom:10px" });
        box.appendChild(h("div", { style: "font-weight:600;margin-bottom:4px" }, [
            h("span", {}, title),
            ts ? h("span", { className: "muted", style: "font-weight:400;margin-left:8px;font-size:12px" }, _miyTs(ts)) : null,
        ]));
        children.forEach(c => c && box.appendChild(c));
        body.appendChild(box);
    };

    if (cyc.backup) {
        const row = h("div");
        if (cyc.backup.overall != null) row.appendChild(_cycleChip(cyc.backup.overall, t("cyc_backup_overall")));
        Object.keys(cyc.backup.guests || {}).sort((a, b) => Number(a) - Number(b)).forEach(vmid => {
            const g = cyc.backup.guests[vmid];
            row.appendChild(_cycleChip(g.state, vmid, g.text));
        });
        section(t("cyc_backup"), cyc.backup.ts, [row]);
    }
    if (cyc.replication) {
        const c = cyc.replication.counts || {};
        const row = h("div", {}, [
            _cycleChip(0, `${t("cyc_ok")}: ${c.ok || 0}`),
            c.warn ? _cycleChip(1, `${t("cyc_warn")}: ${c.warn}`) : null,
            c.crit ? _cycleChip(2, `${t("cyc_crit")}: ${c.crit}`) : null,
            c.unknown ? _cycleChip(3, `${t("cyc_unknown")}: ${c.unknown}`) : null,
        ]);
        const bad = h("div", { style: "font-family:monospace;font-size:11px" });
        (cyc.replication.bad || []).slice(0, 20).forEach(b =>
            bad.appendChild(h("div", {}, `${b.state == null ? "?" : b.state} ${b.service} — ${b.text}`)));
        section(t("cyc_replication"), cyc.replication.ts, [row, bad]);
    }
    if (cyc.maintenance) {
        const row = h("div");
        [["prune", "Prune"], ["gc", "GC"], ["verify", "Verify"]].forEach(([k, label]) => {
            const m = cyc.maintenance[k];
            if (m) row.appendChild(_cycleChip(m.state, label, m.text));
        });
        section(t("cyc_maintenance"), cyc.maintenance.ts, [row]);
    }

    if ((cyc.raw || []).length) {
        const det = h("details", { style: "margin-top:6px" });
        det.appendChild(h("summary", { className: "muted", style: "cursor:pointer" }, t("cyc_raw")));
        cyc.raw.forEach(f => {
            det.appendChild(h("div", { style: "font-family:monospace;font-size:11px;margin-top:6px" },
                `${f.name} · ${_miyTs(f.mtime)}`));
            if ((f.lines || []).length) {
                det.appendChild(h("pre", { style: "font-size:11px;margin:2px 0 0 0;white-space:pre-wrap" }, f.lines.join("\n")));
            }
        });
        body.appendChild(det);
    }
    if (opts.link) {
        const more = h("button", { className: "btn btn-sm", style: "margin-top:10px" }, t("cyc_open_miyagi"));
        more.onclick = () => navigate("miyagi");
        body.appendChild(more);
    }
    return card;
}

// Config form layout: [key, kind]. kind: yn | text | num | day
const MIYAGI_FORM = [
    ["miy_grp_repl", [["ZSYNC", "yn"], ["ZFSTRGT", "text"], ["ZPUSHTAG", "text"], ["ZPUSHLABEL", "text"],
                      ["ZPUSHKEEP", "num"], ["ZPUSHMINKEEP", "num"], ["ZPUSHFILTER", "text"], ["REPLEXCLUDE", "text"]]],
    ["miy_grp_backup", [["BACKUPSERVER", "yn"], ["PBSHOST", "text"], ["PBSPORT", "num"], ["PBSUSER", "text"],
                        ["BACKUPSTORE", "text"], ["BACKUPSTOREPBS", "text"], ["PBS_NAMESPACE", "text"], ["MAINTDAY", "day"],
                        ["BACKUPEXCLUDE", "text"], ["FLEECING_STORAGE", "text"], ["VZDUMP_BWLIMIT", "num"],
                        ["VZDUMP_IONICE", "num"]]],
    ["miy_grp_system", [["SOURCEPORT", "num"], ["SOURCEUSER", "text"], ["UPDATES", "yn"], ["REBOOT", "yn"],
                        ["DYNROUTE", "yn"], ["DDNS_GATEWAY", "text"], ["DDNS_SERVER", "text"]]],
];

function _weekdayName(i) {
    // 1 January 2024 was a Monday; index 0 = Monday as in the stored config.
    return new Date(2024, 0, 1 + i).toLocaleDateString(getLang() === "de" ? "de-DE" : "en-GB", { weekday: "short" });
}

async function viewMiyagi() {
    setContent(loading());
    let hosts;
    try { hosts = await API.get("/api/hosts"); }
    catch (e) { setContent(h("p", { className: "muted" }, e.message || t("failed"))); return; }

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("miy_title")),
        h("p", {}, t("miy_subtitle")),
    ]));
    container.appendChild(h("div", { className: "card", style: "margin-bottom:16px" },
        h("div", { className: "card-body" }, _miyagiCredit())));

    if (!hosts || hosts.length < 2) {
        container.appendChild(h("div", { className: "card" },
            h("div", { className: "card-body" }, t("miy_need_two_hosts"))));
        setContent(container);
        return;
    }
    const hostName = addr => {
        const x = hosts.find(v => v.address === addr);
        return x ? `${x.name || x.address} (${x.address})` : addr;
    };

    // -- pairs across the estate ------------------------------------------------
    const pairsCard = h("div", { className: "card", style: "margin-bottom:16px" });
    const pairsRefresh = h("button", { className: "btn btn-sm" }, t("refresh"));
    pairsCard.appendChild(h("div", { className: "card-header" }, [h("span", {}, t("miy_pairs_title")), pairsRefresh]));
    const pairsBody = h("div", { className: "card-body" });
    pairsCard.appendChild(pairsBody);
    container.appendChild(pairsCard);
    let pairs = [];

    // -- selection ----------------------------------------------------------------
    const mkSel = () => {
        const sel = h("select", { className: "form-control", style: "min-width:240px" });
        sel.appendChild(h("option", { value: "" }, "—"));
        hosts.forEach(x => sel.appendChild(h("option", { value: x.address }, `${x.name || x.address} (${x.address})`)));
        return sel;
    };
    const backupSel = mkSel();
    const sourceSel = mkSel();
    const selCard = h("div", { className: "card", style: "margin-bottom:16px" });
    selCard.appendChild(h("div", { className: "card-header" }, t("miy_select_title")));
    selCard.appendChild(h("div", { className: "card-body" }, h("div", { className: "form-row" }, [
        h("div", { className: "form-group" }, [h("label", {}, t("miy_backup_host")), backupSel]),
        h("div", { className: "form-group" }, [h("label", {}, t("miy_source_host")), sourceSel]),
    ])));
    container.appendChild(selCard);
    const body = h("div");
    container.appendChild(body);
    setContent(container);

    async function refreshPairs() {
        pairsBody.innerHTML = loading();
        try { pairs = (await API.get("/api/miyagi/pairs")).pairs || []; }
        catch (e) { pairs = []; }
        pairsBody.innerHTML = "";
        if (!pairs.length) {
            pairsBody.appendChild(h("p", { className: "muted", style: "margin:0" }, t("miy_pairs_empty")));
            return;
        }
        const tbl = h("table", { className: "data-table", style: "margin:0;font-size:13px;width:100%" });
        tbl.appendChild(h("thead", {}, h("tr", {}, [
            h("th", { style: "width:110px" }, t("miy_col_status")), h("th", {}, t("miy_source_host")),
            h("th", {}, t("miy_backup_host")), h("th", {}, t("miy_col_target")),
            h("th", {}, t("miy_col_mode")), h("th", { style: "width:100px;text-align:right" }, ""),
        ])));
        const tb = h("tbody");
        pairs.forEach(p => {
            const mode = [p.zsync === "yes" ? "ZFS" : null, p.backup === "yes" ? "PBS" : null].filter(Boolean).join(" + ") || "—";
            const open = h("button", { className: "btn btn-sm btn-primary" }, t("miy_open"));
            open.disabled = !p.source_registered;
            open.title = p.source_registered ? "" : t("miy_source_unregistered");
            open.onclick = () => {
                backupSel.value = p.backup_host; sourceSel.value = p.source; renderPair();
                setTimeout(() => selCard.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
            };
            tb.appendChild(h("tr", {}, [
                h("td", {}, p.cycle_status ? _cycleBadge(p.cycle_status) : h("span", { className: "badge badge-stopped" }, t("cyc_status_none"))),
                h("td", {}, hostName(p.source)),
                h("td", {}, [h("span", {}, p.backup_name + " "),
                             p.stale ? h("span", { className: "badge badge-stopped", title: t("miy_stale_hint", _miyTs(p.seen)) }, t("miy_stale")) : null]),
                h("td", { style: "font-family:monospace;font-size:12px" }, p.target || "—"),
                h("td", {}, mode),
                h("td", { style: "text-align:right" }, open),
            ]));
        });
        tbl.appendChild(tb);
        pairsBody.appendChild(tbl);
    }
    pairsRefresh.onclick = refreshPairs;

    // One row of the setup list: state mark, label, detail, actions.
    function stepRow(state, label, detail, actions) {
        const mark = state === true ? ["✓", "badge-success"] : state === false ? ["!", "badge-warning"] : ["?", "badge-stopped"];
        return h("div", { style: "display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-bottom:1px solid var(--border)" }, [
            h("span", { className: "badge " + mark[1], style: "min-width:22px;text-align:center;font-weight:700" }, mark[0]),
            h("div", { style: "flex:1;min-width:0" }, [
                h("div", { style: "font-weight:600" }, label),
                detail ? h("div", { className: "muted", style: "font-size:12px;word-break:break-word" }, detail) : null,
            ]),
            h("div", { style: "display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end" }, actions || []),
        ]);
    }

    // A button that runs an async action, shows the outcome, then reloads.
    function actionBtn(label, fn, { cls = "btn btn-sm", confirmText = "", reload = true } = {}) {
        const b = h("button", { className: cls }, label);
        b.onclick = async () => {
            if (confirmText && !confirm(confirmText)) return;
            b.disabled = true;
            try {
                const r = await fn();
                if (r && r.success === false) toast(r.error || t("failed"), "error");
                else toast(t("miy_done"), "success");
            } catch (e) { toast(e.message || t("failed"), "error"); }
            b.disabled = false;
            if (reload) renderPair();
        };
        return b;
    }

    let renderSeq = 0;
    async function renderPair() {
        const b = backupSel.value, s = sourceSel.value;
        const seq = ++renderSeq;
        body.innerHTML = "";
        if (!b) return;
        if (s && s === b) {
            body.appendChild(h("div", { className: "card" }, h("div", { className: "card-body" }, t("miy_same_host"))));
            return;
        }
        body.innerHTML = loading();
        let st, cyc = null;
        try {
            [st, cyc] = await Promise.all([
                API.get(`/api/miyagi/status?host=${encodeURIComponent(b)}` + (s ? `&source=${encodeURIComponent(s)}` : "")),
                s ? API.get(`/api/backup-cycle?host=${encodeURIComponent(s)}`).catch(() => null) : Promise.resolve(null),
            ]);
        } catch (e) {
            if (seq === renderSeq) { body.innerHTML = ""; body.appendChild(h("p", { className: "muted" }, e.message || t("failed"))); }
            return;
        }
        if (seq !== renderSeq || currentView !== "miyagi") return;
        body.innerHTML = "";
        const mkCard = (title) => {
            const card = h("div", { className: "card", style: "margin-bottom:16px" });
            card.appendChild(h("div", { className: "card-header" }, title));
            const cb = h("div", { className: "card-body" });
            card.appendChild(cb);
            body.appendChild(card);
            return cb;
        };
        const up = st.reachable;
        const cfg = st.config || null;
        const vals = cfg ? cfg.values : {};
        const src = st.source || null;

        // -- backup host ------------------------------------------------------------
        const bc = mkCard(t("miy_card_backup", hostName(b)));
        if (!up) {
            bc.appendChild(h("p", { style: "margin:0 0 10px 0" }, t("miy_backup_down")));
            bc.appendChild(actionBtn(t("miy_wake_now"), () => s && cyc && cyc.wake_mac
                ? API.post("/api/backup-cycle/wake", { host: s })
                : API.post("/api/hosts/wol", { address: b }), { cls: "btn btn-sm btn-primary", reload: false }));
        } else {
            bc.appendChild(stepRow(st.installed, t("miy_step_script"),
                st.installed ? (st.managed ? t("miy_script_commit", st.commit, (st.commit_date || "").slice(0, 10)) : t("miy_script_foreign"))
                             : t("miy_script_missing", st.repo_url),
                [!st.installed ? actionBtn(t("miy_install"), () => API.post("/api/miyagi/install", { host: b }), { cls: "btn btn-sm btn-primary" }) : null,
                 st.managed ? (() => {
                     const btn = h("button", { className: "btn btn-sm" }, t("miy_check_update"));
                     btn.onclick = async () => {
                         btn.disabled = true;
                         try {
                             const u = await API.get(`/api/miyagi/update?host=${encodeURIComponent(b)}`);
                             if (!u.success) toast(u.error || t("failed"), "error");
                             else if (!u.update) toast(t("miy_up_to_date", u.current), "success");
                             else if (confirm(t("miy_update_confirm", u.current, u.available) + "\n\n" + (u.commits || []).join("\n"))) {
                                 const r = await API.post("/api/miyagi/update", { host: b });
                                 toast(r.success ? t("miy_done") : (r.error || t("failed")), r.success ? "success" : "error");
                                 renderPair(); return;
                             }
                         } catch (e) { toast(e.message || t("failed"), "error"); }
                         btn.disabled = false;
                     };
                     return btn;
                 })() : null]));
            const hasZsync = st.bins.includes("bashclub-zsync") && st.bins.includes("checkzfs");
            bc.appendChild(stepRow(hasZsync, t("miy_step_zsync"), hasZsync ? "" : t("miy_zsync_missing"),
                [!hasZsync ? actionBtn(t("miy_install"), () => API.post("/api/replication/install", { host: b })) : null]));
            if (s) {
                const trusted = !!(st.trust && st.trust.probe_ok);
                bc.appendChild(stepRow(trusted, t("miy_step_ssh_source"), trusted ? "" : ((st.trust || {}).output || ""),
                    [!trusted ? actionBtn(t("miy_setup_ssh"), () => API.post("/api/replication/bootstrap-ssh", { target: b, source: s }),
                        { cls: "btn btn-sm btn-primary" }) : null]));
            }
            (st.hooks || []).forEach(hk => {
                bc.appendChild(stepRow(null, `${t("miy_hook")} ${hk.stage}/${hk.name}`,
                    hk.enabled ? t("miy_hook_on") : t("miy_hook_off"),
                    [actionBtn(hk.enabled ? t("miy_disable") : t("miy_enable"),
                        () => API.post("/api/miyagi/hook", { host: b, stage: hk.stage, name: hk.name, enable: !hk.enabled }),
                        { confirmText: hk.enabled ? "" : t("miy_hook_confirm", hk.name) })]));
            });
            const mac = (st.backup || {}).wol_mac || "";
            bc.appendChild(stepRow(!!mac, t("miy_step_wol"), mac || t("miy_wol_unknown"),
                [st.installed ? actionBtn(t("miy_wol_arm"), () => API.post("/api/miyagi/wol-arm", { host: b }),
                    { confirmText: t("miy_wol_confirm") }) : null]));
            const standby = !!(st.backup || {}).standby;
            bc.appendChild(stepRow(standby, t("miy_step_standby"), t("miy_standby_hint"),
                [actionBtn(standby ? t("miy_standby_off") : t("miy_standby_on"),
                    () => API.post("/api/hosts/standby", { address: b, standby: !standby }))]));
        }

        if (!s) {
            body.appendChild(h("p", { className: "muted" }, t("miy_pick_source")));
            return;
        }

        // -- source -------------------------------------------------------------------
        const sc = mkCard(t("miy_card_source", hostName(s)));
        if (!src || !src.reachable) {
            sc.appendChild(h("p", { className: "muted", style: "margin:0" }, t("miy_source_down")));
        } else {
            sc.appendChild(stepRow(src.spool === "ok", t("miy_step_spool"),
                src.spool === "ok" ? t("miy_spool_ok") : t("cyc_spool_" + (src.spool === "not_a_dir" ? "not_a_dir" : "missing")),
                [src.spool === "missing" ? actionBtn(t("miy_create"), () => API.post("/api/backup-cycle/spool-dir", { host: s }),
                    { cls: "btn btn-sm btn-primary" }) : null]));
            const pbs = (src.storages || []).filter(x => x.type === "pbs");
            sc.appendChild(stepRow(pbs.length > 0, t("miy_step_pbs_storage"),
                pbs.length ? pbs.map(x => `${x.name} (${x.status})`).join(", ") : t("miy_pbs_storage_hint"), []));
            sc.appendChild(stepRow(src.pveconf ? true : null, t("miy_step_pveconf"),
                src.pveconf ? t("miy_pveconf_yes") : t("miy_pveconf_no"), []));
            const tagBox = h("div", { style: "margin-top:8px" });
            const tagBtn = h("button", { className: "btn btn-sm" }, t("miy_tag_datasets"));
            tagBtn.onclick = async () => {
                const tag = (vals.ZPUSHTAG || "bashclub:zsync");
                tagBox.innerHTML = loading();
                let r;
                try { r = await API.get(`/api/replication/tagged-datasets?host=${encodeURIComponent(s)}&tag=${encodeURIComponent(tag)}`); }
                catch (e) { tagBox.innerHTML = ""; toast(e.message || t("failed"), "error"); return; }
                tagBox.innerHTML = "";
                tagBox.appendChild(h("p", { className: "muted", style: "font-size:12px" }, t("miy_tag_hint", tag)));
                const boxes = [];
                (r.datasets || []).forEach(d => {
                    const cb = h("input", { type: "checkbox" });
                    cb.checked = !!d.tagged;
                    boxes.push([cb, d]);
                    tagBox.appendChild(h("label", { className: "checkbox-label", style: "display:block;font-family:monospace;font-size:12px" }, [
                        cb, document.createTextNode(" " + d.name + (d.value && d.value !== "all" ? `  [${d.value}]` : "")),
                    ]));
                });
                tagBox.appendChild(actionBtn(t("save"), () => API.post("/api/replication/set-tags", {
                    host: s, tag, value: "all",
                    enable: boxes.filter(([cb, d]) => cb.checked && !d.tagged).map(([, d]) => d.name),
                    disable: boxes.filter(([cb, d]) => !cb.checked && d.tagged).map(([, d]) => d.name),
                }), { cls: "btn btn-sm btn-primary", reload: false }));
            };
            sc.appendChild(tagBtn);
            sc.appendChild(tagBox);
        }

        // -- configuration ----------------------------------------------------------------
        if (up && st.installed) {
            const cc = mkCard(t("miy_card_config", cfg ? cfg.config_path : ""));
            const inputs = {};
            const foreign = new Set((cfg && cfg.foreign) || []);
            const sourceEntry = hosts.find(x => x.address === s) || {};
            const preset = { ZFSTRGT: `rpool/repl/${(src && src.hostname) || sourceEntry.name || "source"}` };
            MIYAGI_FORM.forEach(([grp, fields]) => {
                cc.appendChild(h("div", { style: "font-weight:600;margin:10px 0 6px 0" }, t(grp)));
                const grid = h("div", { style: "display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px 14px" });
                fields.forEach(([key, kind]) => {
                    let inp;
                    const cur = (vals[key] != null && vals[key] !== "") ? vals[key] : (cfg && cfg.exists ? (vals[key] || "") : (preset[key] || vals[key] || ""));
                    if (kind === "yn") {
                        inp = h("select", { className: "form-control" }, [h("option", { value: "yes" }, t("yes")), h("option", { value: "no" }, t("no"))]);
                        inp.value = cur === "yes" ? "yes" : "no";
                    } else if (kind === "day") {
                        inp = h("select", { className: "form-control" });
                        for (let i = 1; i <= 7; i++) inp.appendChild(h("option", { value: String(i) }, _weekdayName(i - 1)));
                        inp.value = cur || "7";
                    } else {
                        inp = h("input", { className: "form-control", type: "text", autocomplete: "off", spellcheck: "false" });
                        inp.value = cur;
                    }
                    if (foreign.has(key)) { inp.disabled = true; inp.title = t("miy_foreign"); }
                    inputs[key] = inp;
                    grid.appendChild(h("div", { className: "form-group", style: "margin:0" }, [
                        h("label", { style: "font-family:monospace;font-size:12px" }, key),
                        inp,
                        h("div", { className: "muted", style: "font-size:11px;margin-top:2px" },
                            foreign.has(key) ? t("miy_foreign") : t("miy_f_" + key)),
                    ]));
                });
                cc.appendChild(grid);
            });
            cc.appendChild(h("p", { className: "muted", style: "font-size:12px;margin:10px 0 0 0" }, t("miy_version_note")));
            if (cfg && cfg.secret_set) cc.appendChild(h("p", { className: "muted", style: "font-size:12px;margin:10px 0 0 0" }, t("miy_secret_kept")));
            if (cfg && (cfg.extra || []).length) {
                cc.appendChild(h("p", { className: "muted", style: "font-size:12px;margin:6px 0 0 0" }, t("miy_extra_kept", cfg.extra.join(", "))));
            }

            // The PBS is reached by the backup host, never by this tool.
            const pbsOut = h("div", { style: "font-size:12px;margin-top:8px" });
            const pbsRow = h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:12px" });
            const keyBtn = h("button", { className: "btn btn-sm" }, t("miy_show_key"));
            keyBtn.onclick = async () => {
                try {
                    const r = await API.post("/api/miyagi/pubkey", { host: b });
                    pbsOut.innerHTML = "";
                    pbsOut.appendChild(h("p", { className: "muted", style: "margin:0 0 4px 0" }, t("miy_key_hint")));
                    const ta = h("textarea", { className: "form-control", readonly: "readonly", rows: "3", style: "font-family:monospace;font-size:11px" });
                    ta.value = r.pubkey || "";
                    pbsOut.appendChild(ta);
                } catch (e) { toast(e.message || t("failed"), "error"); }
            };
            const probeBtn = h("button", { className: "btn btn-sm" }, t("miy_probe_pbs"));
            probeBtn.onclick = async () => {
                probeBtn.disabled = true;
                try {
                    const r = await API.post("/api/miyagi/pbs-probe", { host: b, pbs_host: inputs.PBSHOST.value.trim(),
                        port: inputs.PBSPORT.value.trim(), user: inputs.PBSUSER.value.trim() });
                    pbsOut.innerHTML = "";
                    const msg = r.error ? r.error : r.is_pbs ? t("miy_pbs_ok", r.version)
                        : r.host_key_unknown ? t("miy_pbs_hostkey") : r.reached ? t("miy_pbs_not_pbs") : t("miy_pbs_unreached");
                    pbsOut.appendChild(h("div", { style: `color:var(--${r.is_pbs ? "success" : "warning"})` }, msg));
                    if (!r.is_pbs && r.output) pbsOut.appendChild(h("pre", { style: "font-size:11px;white-space:pre-wrap;margin:4px 0 0 0" }, r.output));
                } catch (e) { toast(e.message || t("failed"), "error"); }
                probeBtn.disabled = false;
            };
            const saveBtn = actionBtn(t("save"), () => {
                const values = {};
                Object.entries(inputs).forEach(([k, el]) => { if (!foreign.has(k)) values[k] = el.value.trim(); });
                return API.post("/api/miyagi/config", { host: b, source: s, values });
            }, { cls: "btn btn-sm btn-primary" });
            pbsRow.appendChild(saveBtn);
            pbsRow.appendChild(keyBtn);
            pbsRow.appendChild(probeBtn);
            cc.appendChild(pbsRow);
            cc.appendChild(pbsOut);
        }

        // -- schedule on the backup host ------------------------------------------------------
        if (up && st.installed && (st.configs || []).length) {
            const zc = mkCard(t("miy_card_schedule"));
            let order = (st.order || []).filter(p => st.configs.includes(p));
            st.configs.forEach(p => { if (!order.includes(p)) order.push(p); });
            const list = h("div", { style: "margin-bottom:10px" });
            const drawOrder = () => {
                list.innerHTML = "";
                order.forEach((p, i) => {
                    const upBtn = h("button", { className: "btn btn-sm", title: t("miy_move_up") }, "↑");
                    const dnBtn = h("button", { className: "btn btn-sm", title: t("miy_move_down") }, "↓");
                    upBtn.disabled = i === 0; dnBtn.disabled = i === order.length - 1;
                    upBtn.onclick = () => { [order[i - 1], order[i]] = [order[i], order[i - 1]]; drawOrder(); };
                    dnBtn.onclick = () => { [order[i + 1], order[i]] = [order[i], order[i + 1]]; drawOrder(); };
                    list.appendChild(h("div", { style: "display:flex;gap:8px;align-items:center;padding:3px 0" }, [
                        h("span", { className: "muted", style: "width:20px" }, String(i + 1) + "."),
                        h("span", { style: "font-family:monospace;font-size:12px;flex:1" }, p),
                        (st.order || []).includes(p) ? null : h("span", { className: "badge badge-warning" }, t("miy_not_scheduled")),
                        upBtn, dnBtn,
                    ]));
                });
            };
            drawOrder();
            zc.appendChild(h("p", { className: "muted", style: "font-size:12px;margin:0 0 8px 0" }, t("miy_schedule_hint")));
            zc.appendChild(list);
            const onBoot = h("input", { type: "checkbox" });
            onBoot.checked = st.wrapper ? !!st.schedule.on_boot : true;
            const shut = h("input", { type: "checkbox" });
            shut.checked = pairs.some(p => p.backup_host === b && p.shutdown === "yes");
            const safety = h("input", { className: "form-control", type: "time", style: "max-width:140px" });
            safety.value = st.schedule.safety_time || "";
            zc.appendChild(h("label", { className: "checkbox-label", style: "display:block" }, [onBoot, document.createTextNode(" " + t("miy_on_boot"))]));
            zc.appendChild(h("label", { className: "checkbox-label", style: "display:block" }, [shut, document.createTextNode(" " + t("miy_shutdown"))]));
            zc.appendChild(h("div", { className: "form-group", style: "margin-top:8px" }, [h("label", {}, t("miy_safety_time")), safety]));
            if ((st.cron || []).length) {
                zc.appendChild(h("pre", { style: "font-size:11px;white-space:pre-wrap;margin:6px 0" }, st.cron.join("\n")));
            }
            zc.appendChild(h("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, [
                actionBtn(t("miy_schedule_save"), async () => {
                    const r = await API.post("/api/miyagi/schedule", { host: b, order, shutdown: shut.checked,
                        on_boot: onBoot.checked, safety_time: safety.value });
                    refreshPairs();
                    return r;
                }, { cls: "btn btn-sm btn-primary", confirmText: shut.checked ? t("miy_shutdown_confirm") : "" }),
                st.wrapper ? actionBtn(t("miy_schedule_remove"), () => API.del("/api/miyagi/schedule", { host: b }),
                    { cls: "btn btn-sm btn-danger", confirmText: t("miy_schedule_remove_confirm") }) : null,
            ]));
        }

        // -- monitoring and wake schedule (kept in this tool) ---------------------------------------
        if (cyc) {
            const wc = mkCard(t("miy_card_watch"));
            const c = cyc.config || {};
            const w = c.wake || {};
            const mon = h("input", { type: "checkbox" }); mon.checked = !!c.monitor;
            const maxAge = h("input", { className: "form-control", type: "number", min: "1", max: "744", style: "max-width:120px" });
            maxAge.value = c.max_age_hours || 26;
            const wakeOn = h("input", { type: "checkbox" }); wakeOn.checked = !!w.enabled;
            const wakeTime = h("input", { className: "form-control", type: "time", style: "max-width:140px" });
            wakeTime.value = w.time || "19:00";
            const expect = h("input", { className: "form-control", type: "number", min: "0.5", max: "72", step: "0.5", style: "max-width:120px" });
            expect.value = w.expect_within_hours || 6;
            const macInp = h("input", { className: "form-control", type: "text", autocomplete: "off", style: "max-width:220px",
                                        placeholder: (st.backup || {}).wol_mac || "aa:bb:cc:dd:ee:ff" });
            macInp.value = w.mac || "";
            const days = [];
            const dayRow = h("div", { style: "display:flex;gap:10px;flex-wrap:wrap" });
            for (let i = 0; i < 7; i++) {
                const cb = h("input", { type: "checkbox" });
                cb.checked = (w.weekdays || [0, 1, 2, 3, 4, 5, 6]).includes(i);
                days.push(cb);
                dayRow.appendChild(h("label", { className: "checkbox-label" }, [cb, document.createTextNode(" " + _weekdayName(i))]));
            }
            wc.appendChild(h("label", { className: "checkbox-label", style: "display:block" }, [mon, document.createTextNode(" " + t("miy_monitor"))]));
            wc.appendChild(h("div", { className: "form-row", style: "margin-top:8px" }, [
                h("div", { className: "form-group" }, [h("label", {}, t("miy_max_age")), maxAge]),
                h("div", { className: "form-group" }, [h("label", {}, t("miy_expect")), expect]),
            ]));
            wc.appendChild(h("label", { className: "checkbox-label", style: "display:block;margin-top:6px" }, [wakeOn, document.createTextNode(" " + t("miy_wake_schedule"))]));
            wc.appendChild(h("div", { className: "form-row", style: "margin-top:8px" }, [
                h("div", { className: "form-group" }, [h("label", {}, t("miy_wake_time")), wakeTime]),
                h("div", { className: "form-group" }, [h("label", {}, t("miy_wake_mac")), macInp]),
            ]));
            wc.appendChild(dayRow);
            wc.appendChild(h("p", { className: "muted", style: "font-size:12px;margin:8px 0" }, t("miy_watch_hint")));
            wc.appendChild(h("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, [
                actionBtn(t("save"), () => API.post("/api/backup-cycle/config", {
                    host: s, monitor: mon.checked, max_age_hours: Number(maxAge.value), backup_host: b,
                    wake: { enabled: wakeOn.checked, mac: macInp.value.trim(), time: wakeTime.value,
                            weekdays: days.map((cb, i) => cb.checked ? i : -1).filter(i => i >= 0),
                            expect_within_hours: Number(expect.value) },
                }), { cls: "btn btn-sm btn-primary" }),
                actionBtn(t("miy_wake_now"), () => API.post("/api/backup-cycle/wake", { host: s }), { reload: false }),
            ]));
            const card = _cycleCard(cyc, { always: true });
            if (card) body.appendChild(card);
        }

        // -- operation ----------------------------------------------------------------------------
        if (up && st.installed) {
            const oc = mkCard(t("miy_card_run"));
            const status = h("div", { className: "muted", style: "font-size:12px;margin-top:8px" });
            const runBtn = (label, withSource) => {
                const btn = h("button", { className: "btn btn-sm btn-primary" }, label);
                btn.onclick = async () => {
                    if (!confirm(t("miy_run_confirm"))) return;
                    btn.disabled = true;
                    try {
                        const r = await API.post("/api/miyagi/run", withSource ? { host: b, source: s } : { host: b });
                        if (!r.success) { toast(r.error || t("failed"), "error"); btn.disabled = false; return; }
                        status.textContent = r.already_running ? t("miy_run_joined") : t("miy_run_started");
                        pollReplicationTask(r.task_id, {
                            maxSeconds: 13 * 3600,
                            onTick: rec => { status.textContent = rec.progress || ""; },
                            onDone: rec => {
                                btn.disabled = false;
                                const res = rec.result || {};
                                status.textContent = (res.success ? "✓ " : "✗ ") + (res.shutdown ? t("miy_run_shutdown") : (res.summary || ""));
                            },
                            onError: msg => { btn.disabled = false; status.textContent = "✗ " + msg; },
                        });
                    } catch (e) { btn.disabled = false; toast(e.message || t("failed"), "error"); }
                };
                return btn;
            };
            const logBtn = (label, which) => {
                const btn = h("button", { className: "btn btn-sm" }, label);
                btn.onclick = () => openModalAsync(label, async () => {
                    const r = await API.get(`/api/miyagi/log?host=${encodeURIComponent(b)}&lines=400&which=${which}`);
                    if (!r.present) return `<p class="muted">${escapeHtml(t("miy_log_empty", r.path || ""))}</p>`;
                    return `<pre style="font-size:11px;white-space:pre-wrap;max-height:60vh;overflow:auto">${escapeHtml(r.content)}</pre>`;
                });
                return btn;
            };
            oc.appendChild(h("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, [
                cfg && cfg.exists ? runBtn(t("miy_run_source"), true) : null,
                st.wrapper ? runBtn(t("miy_run_all"), false) : null,
                logBtn(t("miy_log_run"), "run"),
                logBtn(t("miy_log_cron"), "cron"),
            ]));
            oc.appendChild(status);
        }
    }

    backupSel.onchange = renderPair;
    sourceSel.onchange = renderPair;
    await refreshPairs();
}

async function viewReplication() {
    setContent(loading());
    let hosts;
    try { hosts = await API.get("/api/hosts"); }
    catch (e) { setContent(h("p", { className: "muted" }, e.message || "Failed to load hosts")); return; }

    // Same-host replication (cross-pool backup on a single box) is a valid
    // setup, so a single registered host is enough to start the wizard.
    // We only refuse when there are zero hosts -- nothing to replicate.
    if (!hosts || hosts.length < 1) {
        setContent(h("div", { className: "card" },
            h("div", { className: "card-body" }, t("repl_need_one_host"))));
        return;
    }

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("repl_title")),
        h("p", {}, t("repl_subtitle")),
    ]));

    // -- Existing pairs overview (multi-config) ---------------------------
    // Scans every known host for /etc/bashclub/*.conf so the user sees all
    // replication pairs across the fleet at a glance and can jump to one
    // with a single click — instead of guessing source/target dropdowns.
    const pairsCard = h("div", { className: "card", style: "margin-bottom:16px" });
    const pairsRefreshBtn = h("button", { className: "btn btn-sm" }, t("refresh"));
    const pairsHeader = h("div", { className: "card-header" }, [
        h("span", {}, t("repl_pairs_title")),
        pairsRefreshBtn,
    ]);
    pairsCard.appendChild(pairsHeader);
    const pairsBody = h("div", { className: "card-body" }, h("p", { className: "muted", style: "margin:0" }, t("loading")));
    pairsCard.appendChild(pairsBody);
    container.appendChild(pairsCard);

    async function refreshPairs() {
        pairsBody.innerHTML = loading();
        // Probe every host in parallel; treat failures (host offline, no
        // bashclub installed, etc.) as "no pairs" rather than aborting.
        const probes = await Promise.all(hosts.map(async (hst) => {
            try {
                const r = await API.get("/api/replication/configs?host=" + encodeURIComponent(hst.address));
                // local_mode_removed: true (this zsync refuses an empty source),
                // false (still runs), null (version unknown) -- per host.
                (r.configs || []).forEach(c => { c.local_mode_removed = r.local_mode_removed; c.zsync_version = r.zsync_version; });
                return { host: hst, configs: r.configs || [] };
            } catch (e) {
                return { host: hst, configs: [] };
            }
        }));
        const all = [];
        probes.forEach(p => p.configs.forEach(c => {
            // Hide the bashclub default template that ships with every install
            // (/etc/bashclub/zsync.conf with placeholder source "user@host"
            // and target "pool/dataset"). Only real per-source pairs are
            // interesting in this overview.
            if ((c.path || "").endsWith("/zsync.conf")) return;
            const srcLow = (c.source || "").toLowerCase();
            const tgtLow = (c.target || "").toLowerCase();
            if (srcLow === "user@host" || tgtLow === "pool/dataset") return;
            all.push({ targetHost: p.host, ...c });
        }));

        if (!all.length) {
            pairsBody.innerHTML = "";
            pairsBody.appendChild(h("p", { className: "muted", style: "margin:0" }, t("repl_pairs_empty")));
            return;
        }

        // Layer the per-pair health snapshot on top of the configs list.
        // Health is loaded in parallel; if it fails (e.g. no SSH), the table
        // still renders with "unknown" status badges instead of nothing.
        let healthByKey = {};
        let summary = null;
        try {
            const hr = await API.get("/api/replication/health");
            summary = hr.summary;
            (hr.pairs || []).forEach(p => {
                const k = (p.host_address || "") + "::" + (p.config_path || "");
                healthByKey[k] = p;
            });
        } catch (_) { /* keep going without health */ }

        const fmtAge = (sec) => {
            if (sec == null) return "—";
            if (sec < 90) return Math.round(sec) + " s";
            if (sec < 5400) return Math.round(sec / 60) + " min";
            if (sec < 172800) return Math.round(sec / 3600) + " h";
            return Math.round(sec / 86400) + " d";
        };
        const fmtAbs = (ts) => {
            if (!ts) return "—";
            const d = new Date(ts * 1000);
            return d.toLocaleString();
        };
        const statusClass = (s) => ({
            ok: "badge-success",
            warn: "badge-warning",
            crit: "badge-danger",
            pending: "badge-secondary",
            no_schedule: "badge-secondary",
            standby: "badge-secondary",
        }[s] || "badge-secondary");

        // Top summary banner (hidden if everything is fine)
        pairsBody.innerHTML = "";
        if (summary) {
            const row = h("div", { style: "display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px;font-size:13px" });
            const mkPill = (label, n, cls) =>
                h("span", { className: "badge " + cls, style: "padding:4px 10px" },
                  label + ": " + (n || 0));
            row.appendChild(mkPill(t("repl_health_ok"),    summary.ok,    "badge-success"));
            row.appendChild(mkPill(t("repl_health_warn"),  summary.warn,  "badge-warning"));
            row.appendChild(mkPill(t("repl_health_crit"),  summary.crit,  "badge-danger"));
            if (summary.pending)     row.appendChild(mkPill(t("repl_health_pending"),     summary.pending,     "badge-secondary"));
            if (summary.no_schedule) row.appendChild(mkPill(t("repl_health_no_schedule"), summary.no_schedule, "badge-secondary"));
            if (summary.standby)     row.appendChild(mkPill(t("repl_health_standby"),     summary.standby,     "badge-secondary"));
            pairsBody.appendChild(row);
        }

        const tbl = h("table", { className: "data-table", style: "margin:0;font-size:13px;width:100%" });
        tbl.appendChild(h("thead", {}, h("tr", {}, [
            h("th", { style: "width:90px" }, t("repl_pairs_status")),
            h("th", {}, t("repl_pairs_source")),
            h("th", {}, t("repl_pairs_target_host")),
            h("th", {}, t("repl_pairs_target_ds")),
            h("th", { style: "width:140px" }, t("repl_pairs_last_sync")),
            h("th", { style: "width:90px;text-align:right" }, t("repl_pairs_lag")),
            h("th", {}, t("repl_pairs_path")),
            h("th", { style: "width:200px;text-align:right" }, ""),
        ])));
        const tb = h("tbody");
        all.forEach(p => {
            const sourceAddr = (p.source || "").includes("@") ? p.source.split("@")[1] : (p.source || "");
            const openBtn = h("button", { className: "btn btn-sm btn-primary", style: "margin-right:6px" }, t("repl_pairs_open"));
            const delBtn  = h("button", { className: "btn btn-sm btn-danger" }, t("repl_pairs_delete"));
            openBtn.onclick = () => {
                const srcHst = hosts.find(x => x.address === sourceAddr);
                if (!srcHst) { toast(t("repl_pairs_source_unknown"), "error"); return; }
                sourceSel.value = srcHst.address;
                targetSel.value = p.targetHost.address;
                renderAll();
                setTimeout(() => selCard.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
            };
            delBtn.onclick = () => openDeletePairModal(p);

            const key = (p.targetHost.address || "") + "::" + (p.path || "");
            const hp = healthByKey[key];
            // A config outside the tool's <source-ip>.conf layout cannot be
            // opened or monitored until imported; the row says so instead of
            // pretending to be a pending pair.
            const status = p.needs_import ? "import" : (hp ? hp.status : "pending");
            const importBtn = h("button", { className: "btn btn-sm btn-primary", style: "margin-right:6px" }, t("repl_pairs_import"));
            importBtn.onclick = () => openImportModal(p);
            const lagSec = hp ? hp.lag_seconds : null;
            const lastTs = hp ? hp.last_sync_ts : null;
            const statusBadge = h("span", {
                className: "badge " + statusClass(status),
                title: hp && hp.schedule ? "cron: " + hp.schedule : "",
                style: "min-width:60px;display:inline-block;text-align:center"
            }, t("repl_status_" + status) || status.toUpperCase());

            // A config without a source runs in zsync's local mode, which
            // upstream removed after 1.0.19: still fine on this host, or
            // already broken -- the badge says which, the title says the fix.
            let localBadge = null;
            if (p.local_mode) {
                const broken = p.local_mode_removed === true;
                localBadge = h("span", {
                    className: "badge " + (broken ? "badge-danger" : "badge-warning"),
                    style: "margin-left:6px;font-size:9px",
                    title: broken ? t("repl_local_mode_broken", p.zsync_version || "?") : t("repl_local_mode_hint"),
                }, t("repl_local_mode"));
            }
            tb.appendChild(h("tr", {}, [
                h("td", {}, statusBadge),
                h("td", { style: "font-family:monospace;font-size:12px" }, [document.createTextNode(p.source || "—"), localBadge]),
                h("td", {}, (p.targetHost.name || p.targetHost.address)),
                h("td", { style: "font-family:monospace;font-size:12px" }, p.target || "—"),
                h("td", { style: "font-size:12px" }, fmtAbs(lastTs)),
                h("td", { style: "text-align:right;font-family:monospace;font-size:12px" }, fmtAge(lagSec)),
                h("td", { style: "font-family:monospace;font-size:11px;color:var(--text-secondary)" }, p.path || ""),
                // A pair Miyagi rewrites on every run is opened where it is
                // configured; editing or deleting it here would not last.
                h("td", { style: "text-align:right" }, p.managed_by === "miyagi"
                    ? [(() => {
                        const b = h("button", { className: "btn btn-sm btn-primary", title: t("repl_managed_miyagi_hint") }, t("nav_miyagi"));
                        b.onclick = () => navigate("miyagi");
                        return b;
                    })()]
                    : [p.needs_import ? importBtn : openBtn, delBtn]),
            ]));
        });
        tbl.appendChild(tb);
        pairsBody.appendChild(tbl);
    }

    async function openImportModal(p) {
        // Preview first: the server says exactly what it would move, and
        // whether the target path already exists, before anything changes.
        const pv = await API.get("/api/replication/import/preview?host=" + encodeURIComponent(p.targetHost.address)
            + "&path=" + encodeURIComponent(p.path || ""));
        if (!pv.success) { toast(t("repl_import_failed", pv.error || t("error")), "error"); return; }
        const mono = "font-family:monospace;font-size:12px";
        const row = (label, val) => `<tr><td style="color:var(--text-secondary);padding:2px 10px 2px 0">${escapeHtml(label)}</td><td style="${mono}">${escapeHtml(val || "—")}</td></tr>`;
        let cronHtml;
        if (pv.cron.length === 1) {
            cronHtml = `<p style="margin:10px 0 4px">${escapeHtml(t("repl_import_cron_found"))}</p>
                <div style="${mono};padding:6px 8px;background:var(--bg-secondary);border-radius:4px;word-break:break-all">${escapeHtml(pv.cron[0].raw)}</div>
                <label class="checkbox-label" style="margin-top:8px"><input type="checkbox" id="ri-adopt" checked> ${escapeHtml(t("repl_import_adopt_cron"))}</label>`;
        } else if (pv.cron.length > 1) {
            cronHtml = `<p style="margin:10px 0 4px;color:var(--warning,#d29922)">${escapeHtml(t("repl_import_cron_many"))}</p>
                ${pv.cron.map(c => `<div style="${mono};padding:4px 8px;word-break:break-all">${escapeHtml(c.raw)}</div>`).join("")}`;
        } else {
            cronHtml = `<p style="margin:10px 0 4px;color:var(--text-secondary)">${escapeHtml(t("repl_import_cron_none"))}</p>`;
        }
        const existsHtml = pv.canonical_exists
            ? `<p style="margin-top:10px;color:var(--danger)">${escapeHtml(t("repl_import_exists", pv.canonical_path))}</p>` : "";
        const userHtml = pv.source_user && pv.source_user !== "root"
            ? `<p style="margin-top:8px;color:var(--warning,#d29922);font-size:12px">${escapeHtml(t("repl_import_user_note", pv.source_user))}</p>` : "";
        const body = `<table style="border-collapse:collapse">
                ${row(t("repl_import_from"), pv.path)}
                ${row(t("repl_import_to"), pv.canonical_path)}
                ${row(t("repl_pairs_source"), pv.source)}
                ${row(t("repl_pairs_target_ds"), pv.target)}
            </table>${cronHtml}${existsHtml}${userHtml}
            <p style="margin-top:10px;font-size:12px;color:var(--text-secondary)">${escapeHtml(t("repl_import_backup_note"))}</p>`;
        openModal(t("repl_import_title"), body, async () => {
            const adoptEl = document.getElementById("ri-adopt");
            const r = await API.post("/api/replication/import",
                { host: p.targetHost.address, path: p.path, adopt_cron: !!(adoptEl && adoptEl.checked) });
            closeModal();
            if (r.success) {
                toast(t("repl_import_done", r.config_path), "success");
                if (r.cron === "adopted_old_kept") toast(t("repl_import_old_cron_kept"), "error");
                refreshPairs();
            } else {
                toast(t("repl_import_failed", r.error || t("error")), "error");
            }
        });
    }

    function openDeletePairModal(p) {
        // Two-stage delete: ask whether to also wipe the replica target dataset.
        const targetLabel = p.target ? p.target : "—";
        const purgeCb = h("input", { type: "checkbox", id: "repl-purge-cb" });
        const childrenCb = h("input", { type: "checkbox", id: "repl-purge-children-cb" });
        const body = h("div", {}, [
            h("p", {}, t("repl_pairs_delete_intro").replace("{src}", p.source || "?").replace("{tgt}", (p.targetHost.name || p.targetHost.address))),
            h("p", { style: "font-size:12px;color:var(--text-secondary)" }, t("repl_pairs_delete_what")),
            h("ul", { style: "font-size:13px;margin:6px 0 12px 18px;color:var(--text-secondary)" }, [
                h("li", {}, t("repl_pairs_delete_li_cron")),
                h("li", {}, t("repl_pairs_delete_li_config").replace("{path}", p.path || "?")),
            ]),
            h("label", { style: "display:flex;align-items:flex-start;gap:8px;padding:10px;background:rgba(220,53,69,0.08);border:1px solid var(--danger);border-radius:6px;cursor:pointer;margin-bottom:8px" }, [
                purgeCb,
                h("div", {}, [
                    h("div", { style: "font-weight:600;color:var(--danger)" }, t("repl_pairs_purge_label")),
                    h("div", { style: "font-size:12px;color:var(--text-secondary);margin-top:3px" },
                        t("repl_pairs_purge_hint").replace("{ds}", targetLabel)),
                ]),
            ]),
            h("label", { style: "display:flex;align-items:flex-start;gap:8px;padding:10px;background:rgba(220,53,69,0.08);border:1px solid var(--danger);border-radius:6px;cursor:pointer" }, [
                childrenCb,
                h("div", {}, [
                    h("div", { style: "font-weight:600;color:var(--danger)" }, t("repl_pairs_purge_children_label")),
                    h("div", { style: "font-size:12px;color:var(--text-secondary);margin-top:3px" },
                        t("repl_pairs_purge_children_hint").replace("{ds}", targetLabel)),
                ]),
            ]),
        ]);
        const confirmBtn = h("button", { className: "btn btn-danger" }, t("repl_pairs_delete"));
        const cancelBtn = h("button", { className: "btn" }, t("cancel"));
        cancelBtn.onclick = closeModal;
        confirmBtn.onclick = async () => {
            const purge = purgeCb.checked;
            const purgeChildren = childrenCb.checked;
            // Strongest warning wins on the OS-level confirm dialog
            const phrase = purgeChildren ? t("repl_pairs_purge_children_confirm").replace("{ds}", targetLabel)
                          : purge ? t("repl_pairs_purge_confirm").replace("{ds}", targetLabel)
                          : t("repl_pairs_delete_confirm");
            if (!confirm(phrase)) return;
            confirmBtn.disabled = true;
            try {
                const url = "/api/replication/config?host=" + encodeURIComponent(p.targetHost.address) +
                            "&source=" + encodeURIComponent(p.source) +
                            (purge ? "&purge=1" : "") +
                            (purgeChildren ? "&purge_children=1" : "");
                const r = await API.del(url, {});
                if (!r.success) {
                    toast(r.error || t("failed"), "error");
                    closeModal(); refreshPairs(); return;
                }
                // Cron + config removal already happened synchronously above.
                // Optional purge tasks run in the background — close the modal
                // immediately and surface their final tally via toasts.
                closeModal(); refreshPairs();
                toast(t("repl_pairs_delete_done"), "success");
                if (purge && r.purge_task_id) {
                    toast(t("repl_pairs_purge_started"), "info");
                    pollReplicationTask(r.purge_task_id, {
                        onDone: (rec) => {
                            const res = rec.result || {};
                            // The task itself can refuse if source pools
                            // can't be enumerated (refusing is success-by-
                            // safety, not an error). Surface that clearly.
                            if (res.success === false && res.error) {
                                toast(res.error, "warning"); return;
                            }
                            const n = res.snapshots_destroyed_count || 0;
                            let msg = n > 0 ? t("repl_pairs_purge_done").replace("{n}", String(n))
                                            : t("repl_pairs_purge_none");
                            if (res.snapshots_failed_count) {
                                msg += " (" + res.snapshots_failed_count + " " + t("repl_pairs_purge_failed_n") + ")";
                            }
                            toast(msg, "success");
                        },
                        onError: (msg) => toast(msg || t("failed"), "error"),
                    });
                }
                if (purgeChildren && r.purge_children_task_id) {
                    toast(t("repl_pairs_purge_children_started"), "info");
                    pollReplicationTask(r.purge_children_task_id, {
                        onDone: (rec) => {
                            const res = rec.result || {};
                            if (res.success === false && res.error) {
                                toast(res.error, "warning"); return;
                            }
                            const n = res.children_destroyed_count || 0;
                            let msg = n > 0 ? t("repl_pairs_purge_children_done").replace("{n}", String(n))
                                            : t("repl_pairs_purge_children_none");
                            if (res.children_failed_count) {
                                msg += " (" + res.children_failed_count + " " + t("repl_pairs_purge_failed_n") + ")";
                            }
                            if (res.skipped_unrelated_count) {
                                msg += " — " + t("repl_pairs_skipped_unrelated").replace("{n}", String(res.skipped_unrelated_count));
                            }
                            toast(msg, "success");
                        },
                        onError: (msg) => toast(msg || t("failed"), "error"),
                    });
                }
            } catch (e) { toast(e.message, "error"); }
            finally { confirmBtn.disabled = false; }
        };
        // openModal takes HTML strings; we want DOM nodes for the checkbox
        // event-binding to survive. Open empty, then replace body+footer.
        openModal(t("repl_pairs_delete_title"), "");
        const mb = document.getElementById("modal-body");
        const mf = document.getElementById("modal-footer");
        mb.innerHTML = ""; mb.appendChild(body);
        mf.innerHTML = "";
        mf.appendChild(cancelBtn);
        mf.appendChild(confirmBtn);
    }

    pairsRefreshBtn.onclick = refreshPairs;

    // pollReplicationTask is defined globally near the top of the file —
    // the DR view (reverse-sync) reuses it, so it lives outside this
    // closure now.

    // -- Step 1: Source + Target host selection ----------------------------
    const selCard = h("div", { className: "card" });
    selCard.appendChild(h("div", { className: "card-header" },
        "1. " + t("repl_pair_title")));
    const selBody = h("div", { className: "card-body" });

    const mkOptions = (selectedAddr) => {
        const opts = [h("option", { value: "" }, "— " + t("repl_choose") + " —")];
        hosts.forEach(hst => {
            const opt = h("option", { value: hst.address }, (hst.name || hst.address) + " (" + hst.address + ")");
            if (selectedAddr === hst.address) opt.selected = true;
            opts.push(opt);
        });
        return opts;
    };

    const sourceSel = h("select", { className: "form-input", style: "width:100%" }, mkOptions(""));
    const targetSel = h("select", { className: "form-input", style: "width:100%" }, mkOptions(""));

    const selGrid = h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:12px" }, [
        h("div", {}, [
            h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("repl_source_host")),
            sourceSel,
            h("div", { style: "font-size:11px;color:var(--text-secondary);margin-top:3px" }, t("repl_source_host_hint")),
        ]),
        h("div", {}, [
            h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("repl_target_host")),
            targetSel,
            h("div", { style: "font-size:11px;color:var(--text-secondary);margin-top:3px" }, t("repl_target_host_hint")),
        ]),
    ]);
    selBody.appendChild(selGrid);
    selCard.appendChild(selBody);
    container.appendChild(selCard);

    // Mount points for dynamic sections (rendered after host pair is chosen)
    const setupMount    = h("div");
    const datasetsMount = h("div");
    const configMount   = h("div");
    const logMount      = h("div");
    container.appendChild(setupMount);
    container.appendChild(datasetsMount);
    container.appendChild(configMount);
    container.appendChild(logMount);

    setContent(container);

    sourceSel.onchange = () => renderAll();
    targetSel.onchange = () => renderAll();

    // Initial load of the existing-pairs overview
    refreshPairs();

    async function renderAll() {
        setupMount.innerHTML = "";
        datasetsMount.innerHTML = "";
        configMount.innerHTML = "";
        logMount.innerHTML = "";

        const src = hosts.find(x => x.address === sourceSel.value);
        const tgt = hosts.find(x => x.address === targetSel.value);
        if (!src || !tgt) return;
        // Same-host replication is valid -- a legitimate setup for
        // cross-pool backups within one box (e.g. rpool/data → tank/repl
        // on the same machine). Show a non-blocking hint and continue.
        const sameHost = (src.address === tgt.address);
        if (sameHost) {
            setupMount.appendChild(h("div", {
                className: "card",
                style: "margin-top:16px;border-left:3px solid var(--accent)"
            }, h("div", { className: "card-body", style: "font-size:13px" },
                t("repl_same_host_note"))));
        }

        // qs targets the (replication) target host; qsPair adds source so the
        // backend resolves the per-source config file (/etc/bashclub/<src-ip>.conf).
        const qs = "?host=" + encodeURIComponent(tgt.address);
        const qsPair = qs + "&source=" + encodeURIComponent(src.address);
        const qsSrc = "?host=" + encodeURIComponent(src.address);

        // Load status for BOTH hosts — loading() returns an HTML string, not a node
        setupMount.innerHTML = loading();
        let status, srcStatus;
        try {
            [status, srcStatus] = await Promise.all([
                API.get("/api/replication/status" + qsPair),
                API.get("/api/replication/status" + qsSrc),
            ]);
        }
        catch (e) { setupMount.innerHTML = `<p class="muted">${escapeHtml(e.message || "Failed")}</p>`; return; }
        setupMount.innerHTML = "";

        // -- Step 2: Setup (install + SSH bootstrap) --------------------
        const setupCard = h("div", { className: "card", style: "margin-top:16px" });
        setupCard.appendChild(h("div", { className: "card-header" },
            "2. " + t("repl_setup_title")));
        const setupBody = h("div", { className: "card-body" });
        setupCard.appendChild(setupBody);
        setupMount.appendChild(setupCard);

        // Status badges — show PVE + zsync status for BOTH hosts
        const mkPveBadge = (label, st) => {
            const cls = st.is_pve ? "badge-success" : "badge-danger";
            // pveversion output: "pve-manager/8.4.1/abc (running kernel: ...)"
            // -> show just the bare version number (was: split[1] => "((running")
            const ver = (st.pve_version && (st.pve_version.match(/\/(\d+[\d.]*)/) || [])[1]) || "";
            const txt = (st.is_pve ? "\u2713 " : "\u2717 ") + label + " PVE" + (ver ? " " + ver : "");
            return h("span", { className: "badge " + cls, title: st.pve_version || "" }, txt);
        };
        const mkRepoBadge = (label, st) => {
            const ok = !!st.repo_present;
            return h("span", { className: "badge " + (ok ? "badge-success" : "badge-danger") },
                (ok ? "\u2713 " : "\u2717 ") + label + " " + t("repl_repo") + ": " + (ok ? t("repl_repo_present") : t("repl_repo_missing")));
        };
        const mkZsyncBadge = (label, st) => {
            const cls = st.installed ? "badge-success" : "badge-danger";
            return h("span", { className: "badge " + cls },
                (st.installed ? "\u2713 " : "\u2717 ") + label + " " + t("repl_setup_zsync") + ": " +
                (st.installed ? t("repl_installed") + (st.version ? " " + st.version : "") : t("repl_not_installed")));
        };
        const srcLabel = "[" + t("repl_source_short") + "]";
        const tgtLabel = "[" + t("repl_target_short") + "]";
        const badgeRow = h("div", { style: "display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap" });
        badgeRow.appendChild(mkPveBadge(srcLabel, srcStatus));
        badgeRow.appendChild(mkPveBadge(tgtLabel, status));
        badgeRow.appendChild(mkRepoBadge(srcLabel, srcStatus));
        badgeRow.appendChild(mkRepoBadge(tgtLabel, status));
        const zsyncBadgeSrc = mkZsyncBadge(srcLabel, srcStatus);
        const zsyncBadge = mkZsyncBadge(tgtLabel, status);
        badgeRow.appendChild(zsyncBadgeSrc);
        badgeRow.appendChild(zsyncBadge);
        const sshBadgeWrap = h("span", {}); // pre-flight probe fills this
        badgeRow.appendChild(sshBadgeWrap);
        setupBody.appendChild(badgeRow);

        // Pre-flight: does passwordless SSH target->source already work?
        // Drives the green/red badge AND lets the setup button skip the
        // bootstrap when trust is already established.
        let sshTrustOk = null;   // null = unknown (probe pending or errored)
        const sshDir = "SSH " + tgtLabel + "→" + srcLabel + ": ";
        const fillSshBadge = () => {
            sshBadgeWrap.innerHTML = "";
            const cls = sshTrustOk === true ? "badge-success" : (sshTrustOk === false ? "badge-danger" : "badge-stopped");
            const icon = sshTrustOk === true ? "✓ " : (sshTrustOk === false ? "✗ " : "⋯ ");
            sshBadgeWrap.appendChild(h("span", { className: "badge " + cls },
                icon + sshDir + (sshTrustOk === true ? t("repl_ssh_ok") : (sshTrustOk === false ? t("repl_ssh_not_ok") : "…"))));
        };
        fillSshBadge();
        (async () => {
            try {
                const p = await API.post("/api/replication/ssh-probe", { target: tgt.address, source: src.address });
                sshTrustOk = !!(p && p.probe_ok);
            } catch (e) { sshTrustOk = null; }
            fillSshBadge();
        })();

        // Warn if either host isn't PVE
        if (!srcStatus.is_pve || !status.is_pve) {
            setupBody.appendChild(h("div", { className: "alert alert-warning", style: "margin-bottom:10px;font-size:12px" },
                t("repl_pve_warning")));
        }

        setupBody.appendChild(h("p", { style: "font-size:13px;color:var(--text-secondary);margin-bottom:10px" },
            t("repl_setup_desc").replace("{source}", src.name || src.address).replace("{target}", tgt.name || tgt.address)));

        const setupBtn = h("button", { className: "btn btn-primary" }, t("repl_setup_btn"));
        const setupResult = h("div", { style: "margin-top:10px;font-size:12px" });
        setupBody.appendChild(setupBtn);
        setupBody.appendChild(setupResult);

        setupBtn.onclick = async () => {
            if (!confirm(t("repl_setup_confirm"))) return;
            setupBtn.disabled = true;
            setupResult.innerHTML = "";
            const steps = h("div");
            setupResult.appendChild(steps);
            const addStep = (label, state) => {
                steps.appendChild(h("div", { style: "margin:3px 0" }, [
                    h("span", { style: "display:inline-block;width:20px;text-align:center;color:" + (state === "ok" ? "var(--success)" : state === "fail" ? "var(--danger)" : "var(--text-secondary)") }, state === "ok" ? "\u2713" : state === "fail" ? "\u2717" : "\u22ef"),
                    h("span", {}, " " + label),
                ]));
            };

            // Step A: install on BOTH hosts (zsync needs to be on both ends).
            // Already-installed hosts are skipped (green pre-check badge).
            let installedSomething = false;
            const installOn = async (label, hostAddr, statusRef, badge) => {
                if (statusRef.installed) {
                    addStep(t("repl_setup_step_install") + " " + label + " — " + t("repl_installed"), "ok");
                    return true;
                }
                setupBtn.textContent = t("repl_installing") + " " + label;
                addStep(t("repl_setup_step_install") + " " + label, "pending");
                try {
                    const r = await API.post("/api/replication/install?host=" + encodeURIComponent(hostAddr), {});
                    steps.lastChild.remove();
                    addStep(t("repl_setup_step_install") + " " + label, r.success ? "ok" : "fail");
                    if (!r.success) {
                        openModal(t("repl_install_failed") + " — " + label, `<pre class="output">${escapeHtml((r.stderr || "") + "\n\n" + (r.stdout || ""))}</pre>`);
                        return false;
                    }
                    statusRef.installed = true;
                    installedSomething = true;
                    badge.className = "badge badge-success";
                    badge.textContent = "\u2713 " + label + " " + t("repl_setup_zsync") + ": " + t("repl_installed");
                    return true;
                } catch (e) {
                    steps.lastChild.remove();
                    addStep(t("repl_setup_step_install") + " " + label + " — " + e.message, "fail");
                    return false;
                }
            };
            if (!(await installOn(srcLabel, src.address, srcStatus, zsyncBadgeSrc))) {
                setupBtn.disabled = false; setupBtn.textContent = t("repl_setup_btn"); return;
            }
            if (!(await installOn(tgtLabel, tgt.address, status, zsyncBadge))) {
                setupBtn.disabled = false; setupBtn.textContent = t("repl_setup_btn"); return;
            }

            // Step B: SSH bootstrap target → source — skipped when the
            // pre-flight probe already confirmed passwordless access.
            if (sshTrustOk === true) {
                addStep(t("repl_setup_step_ssh") + " — " + t("repl_ssh_skipped"), "ok");
                toast(installedSomething ? t("repl_setup_ok") : t("repl_setup_nothing_todo"), "success");
                if (installedSomething) renderAll();
                setupBtn.disabled = false;
                setupBtn.textContent = t("repl_setup_btn");
                return;
            }
            setupBtn.textContent = t("repl_setup_step_ssh");
            addStep(t("repl_setup_step_ssh"), "pending");
            try {
                const r = await API.post("/api/replication/bootstrap-ssh", { target: tgt.address, source: src.address });
                steps.lastChild.remove();
                addStep(t("repl_ssh_step_key") + (r.key_generated ? " (" + t("repl_ssh_generated") + ")" : " (" + t("repl_ssh_existing") + ")"), r.target_pubkey ? "ok" : "fail");
                addStep(t("repl_ssh_step_kh"), r.known_hosts_updated ? "ok" : "fail");
                addStep(t("repl_ssh_step_ak"), r.authorized_keys_updated ? "ok" : "fail");
                addStep(t("repl_ssh_step_probe"), r.probe_ok ? "ok" : "fail");
                if (r.probe_output && !r.probe_ok) {
                    setupResult.appendChild(h("pre", { style: "font-size:11px;margin-top:6px;padding:6px;background:var(--bg-primary);border-radius:4px;white-space:pre-wrap" }, r.probe_output));
                }
                sshTrustOk = !!r.success;
                fillSshBadge();
                if (r.success) {
                    toast(t("repl_setup_ok"), "success");
                    // re-render to unlock the following sections (status refresh)
                    renderAll();
                } else {
                    toast(r.error || t("repl_ssh_bootstrap_failed"), "error");
                }
            } catch (e) { toast(e.message, "error"); }
            finally {
                setupBtn.disabled = false;
                setupBtn.textContent = t("repl_setup_btn");
            }
        };

        // Bail here if not installed — user must click Setup first
        if (!status.installed) return;

        // -- Step 3: Datasets to replicate (from SOURCE) ------------------
        const dsCard = h("div", { className: "card", style: "margin-top:16px" });
        dsCard.appendChild(h("div", { className: "card-header" },
            "3. " + t("repl_datasets_title")));
        const dsBody = h("div", { className: "card-body" });
        dsCard.appendChild(dsBody);
        datasetsMount.appendChild(dsCard);

        dsBody.appendChild(h("p", { style: "font-size:13px;color:var(--text-secondary);margin-bottom:8px" },
            t("repl_datasets_desc").replace("{source}", src.name || src.address)));

        const tagInputRow = h("div", { style: "display:flex;gap:8px;align-items:center;margin-bottom:10px" }, [
            h("label", { style: "font-size:12px;color:var(--text-secondary)" }, t("repl_f_tag") + ":"),
            h("input", { type: "text", className: "form-input", id: "repl-tag-input", value: (status.config && status.config.tag) || "bashclub:zsync", style: "max-width:220px" }),
            h("button", { className: "btn btn-sm" }, t("refresh")),
        ]);
        const tagInput = tagInputRow.querySelector("input");
        const tagRefreshBtn = tagInputRow.querySelector("button");
        dsBody.appendChild(tagInputRow);

        const dsListWrap = h("div", { style: "max-height:320px;overflow:auto;border:1px solid var(--border);border-radius:4px;padding:8px;background:var(--bg-primary)" }, t("loading"));
        dsBody.appendChild(dsListWrap);

        const dsActionRow = h("div", { style: "margin-top:10px;display:flex;gap:8px;flex-wrap:wrap" });
        const dsSaveBtn = h("button", { className: "btn btn-primary" }, t("repl_datasets_apply"));
        dsActionRow.appendChild(dsSaveBtn);
        dsBody.appendChild(dsActionRow);

        // Track initial state so we only send diffs on Apply
        let initialTagged = new Set();
        let currentChecks = new Map(); // name -> checkbox

        async function loadDatasets() {
            const srcQs = "?host=" + encodeURIComponent(src.address) + "&tag=" + encodeURIComponent(tagInput.value.trim() || "bashclub:zsync");
            dsListWrap.textContent = t("loading");
            try {
                const r = await API.get("/api/replication/tagged-datasets" + srcQs);
                dsListWrap.innerHTML = "";
                currentChecks.clear();
                initialTagged = new Set();
                if (!r.datasets || !r.datasets.length) {
                    dsListWrap.appendChild(h("p", { className: "muted" }, t("repl_datasets_none")));
                    return;
                }
                r.datasets.forEach(d => {
                    if (d.tagged) initialTagged.add(d.name);
                    const row = h("label", { style: "display:flex;gap:8px;padding:4px 6px;align-items:center;cursor:pointer;border-radius:3px" });
                    const cb = h("input", { type: "checkbox" });
                    if (d.tagged) cb.checked = true;
                    currentChecks.set(d.name, cb);
                    row.appendChild(cb);
                    row.appendChild(h("span", { style: "font-family:monospace;font-size:13px;flex:1" }, d.name));
                    // Only "all" is a tick. "subvols" and "exclude" are shown as
                    // what they are and left alone on save unless touched.
                    if (d.value && d.value !== "all") {
                        row.appendChild(h("span", { className: "badge badge-warning",
                            style: "font-size:11px", title: t("repl_ds_value_note") }, d.value));
                    }
                    row.appendChild(h("span", { style: "font-size:11px;color:var(--text-secondary)" }, d.type));
                    dsListWrap.appendChild(row);
                });
            } catch (e) { dsListWrap.innerHTML = `<p class="muted">${escapeHtml(e.message)}</p>`; }
        }
        tagRefreshBtn.onclick = loadDatasets;
        loadDatasets();

        dsSaveBtn.onclick = async () => {
            const tag = tagInput.value.trim() || "bashclub:zsync";
            const enable = [], disable = [];
            currentChecks.forEach((cb, name) => {
                if (cb.checked && !initialTagged.has(name)) enable.push(name);
                if (!cb.checked && initialTagged.has(name)) disable.push(name);
            });
            if (!enable.length && !disable.length) { toast(t("repl_datasets_nochange"), "info"); return; }
            dsSaveBtn.disabled = true;
            try {
                const r = await API.post("/api/replication/set-tags", {
                    host: src.address, tag, enable, disable,
                });
                if (r.success) {
                    toast(t("repl_datasets_applied").replace("{n}", String(enable.length + disable.length)), "success");
                    loadDatasets();
                } else {
                    const failed = (r.results || []).filter(x => !x.success).map(x => x.dataset + ": " + (x.stderr || "?"));
                    openModal(t("repl_datasets_failed"), `<pre class="output">${escapeHtml(failed.join("\n"))}</pre>`);
                }
            } catch (e) { toast(e.message, "error"); }
            finally { dsSaveBtn.disabled = false; }
        };

        // -- Step 4: Config -----------------------------------------------
        const cfgCard = h("div", { className: "card", style: "margin-top:16px" });
        cfgCard.appendChild(h("div", { className: "card-header" },
            "4. " + t("repl_config_title", status.config_path || "")));
        const cfgBody = h("div", { className: "card-body" });
        cfgCard.appendChild(cfgBody);
        configMount.appendChild(cfgCard);

        const v = status.config || {};
        const defSourceStr = (src.user || "root") + "@" + src.address;
        const defSourcePort = String(src.port || 22);

        // Target dataset dropdown — restricted to filesystems whose
        // com.sun:auto-snapshot=false (the contract zsync expects on its
        // replica targets, otherwise zfs-auto-snapshot pollutes the
        // replicated datasets with rotating snapshots that fight with
        // zsync's stream baseline).
        let datasets = [];
        try {
            const ds = await API.get("/api/replication/target-candidates" + qs);
            datasets = (ds.datasets || []).map(d => d.name).filter(Boolean);
        } catch (_) {}

        const tgtSelect = h("select", { className: "form-input", style: "width:100%" }, [
            h("option", { value: "" }, "— " + t("repl_choose") + " —"),
            ...datasets.map(name => {
                const opt = h("option", { value: name }, name);
                if (name === v.target) opt.selected = true;
                return opt;
            }),
            h("option", { value: "__new__" }, "+ " + t("repl_create_target")),
        ]);
        // Tiny status line beneath the dropdown — explains why fewer
        // datasets show up here than under "Datasets / Pools".
        const tgtFilterInfo = h("div", {
            style: "font-size:11px;color:var(--text-secondary);margin-top:4px;font-style:italic"
        }, datasets.length === 0
            ? t("repl_target_filter_empty")
            : t("repl_target_filter_info").replace("{n}", String(datasets.length)));
        const tgtNewInput = h("input", { type: "text", className: "form-input", style: "margin-top:6px;display:none", placeholder: "rpool/repl", value: "rpool/repl" });
        const tgtCreateBtn = h("button", { className: "btn btn-sm btn-warning", style: "margin-top:6px;margin-left:6px;display:none" }, t("repl_create_target_btn"));
        tgtSelect.onchange = () => {
            const show = tgtSelect.value === "__new__";
            tgtNewInput.style.display = show ? "inline-block" : "none";
            tgtCreateBtn.style.display = show ? "inline-block" : "none";
        };
        tgtCreateBtn.onclick = async () => {
            const name = tgtNewInput.value.trim();
            if (!name) { toast(t("repl_create_target_missing"), "error"); return; }
            if (!confirm(t("repl_create_target_confirm").replace("{ds}", name))) return;
            tgtCreateBtn.disabled = true;
            try {
                const r = await API.post("/api/replication/create-target" + qs, { dataset: name });
                if (r.success) {
                    toast(r.created ? t("repl_create_target_created") : t("repl_create_target_existed"), "success");
                    const opt = h("option", { value: name }, name);
                    opt.selected = true;
                    tgtSelect.insertBefore(opt, tgtSelect.querySelector("option[value='__new__']"));
                    tgtSelect.value = name;
                    tgtNewInput.style.display = "none";
                    tgtCreateBtn.style.display = "none";
                } else {
                    toast(r.error || r.stderr || t("failed"), "error");
                }
            } catch (e) { toast(e.message, "error"); }
            finally { tgtCreateBtn.disabled = false; }
        };

        const cfgInputs = {};
        const form = h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:12px" });

        const tgtCell = h("div");
        tgtCell.appendChild(h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("repl_f_target")));
        tgtCell.appendChild(tgtSelect);
        tgtCell.appendChild(tgtFilterInfo);
        tgtCell.appendChild(h("div", { style: "white-space:nowrap" }, [tgtNewInput, tgtCreateBtn]));
        tgtCell.appendChild(h("div", { style: "font-size:11px;color:var(--text-secondary);margin-top:3px" }, t("repl_h_target")));
        form.appendChild(tgtCell);
        cfgInputs.target = { get: () => tgtSelect.value === "__new__" ? tgtNewInput.value.trim() : tgtSelect.value };

        const srcCell = h("div");
        srcCell.appendChild(h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("repl_f_source")));
        const srcInput = h("input", { type: "text", className: "form-input", value: defSourceStr, readonly: true, style: "color:var(--text-primary);background:var(--bg-input);cursor:not-allowed" });
        srcCell.appendChild(srcInput);
        srcCell.appendChild(h("div", { style: "font-size:11px;color:var(--text-secondary);margin-top:3px" }, t("repl_h_source_auto")));
        form.appendChild(srcCell);
        cfgInputs.source = { get: () => srcInput.value.trim() };

        // Field list mirrors the upstream default /etc/bashclub/zsync.conf.
        // ``def`` is the value applied when the field is left empty on save —
        // the placeholder shows it, so the form looks clean but a save still
        // produces a complete, ready-to-run config.
        const simple = [
            { key: "sshport",                      label: "repl_f_sshport",                      hint: "repl_h_sshport",                      def: String(defSourcePort || "22") },
            { key: "tag",                          label: "repl_f_tag",                          hint: "repl_h_tag",                          def: "bashclub:zsync" },
            { key: "snapshot_filter",              label: "repl_f_snapshot_filter",              hint: "repl_h_snapshot_filter",              def: "hourly|daily|weekly|monthly" },
            { key: "min_keep",                     label: "repl_f_min_keep",                     hint: "repl_h_min_keep",                     def: "2" },
            { key: "zfs_auto_snapshot_keep",       label: "repl_f_zas_keep",                     hint: "repl_h_zas_keep",                     def: "0" },
            { key: "zfs_auto_snapshot_label",      label: "repl_f_zas_label",                    hint: "repl_h_zas_label",                    def: "backup" },
            { key: "zfs_auto_snapshot_engine",     label: "repl_f_engine",                       hint: "repl_h_engine",                       def: "internal" },
            { key: "prefix",                       label: "repl_f_prefix",                       hint: "",                                    def: "" },
            { key: "suffix",                       label: "repl_f_suffix",                       hint: "",                                    def: "" },
            { key: "checkzfs_disabled",            label: "repl_f_checkzfs_disabled",            hint: "repl_h_checkzfs_disabled",            def: "0" },
            { key: "checkzfs_local",               label: "repl_f_checkzfs_local",               hint: "repl_h_checkzfs_local",               def: "0" },
            { key: "checkzfs_prefix",              label: "repl_f_checkzfs_prefix",              hint: "repl_h_checkzfs_prefix",              def: "zsync" },
            { key: "checkzfs_max_age",             label: "repl_f_checkzfs_max_age",             hint: "repl_h_checkzfs_max_age",             def: "1500,6000" },
            { key: "checkzfs_max_snapshot_count",  label: "repl_f_checkzfs_max_count",           hint: "repl_h_checkzfs_max_count",           def: "150,165" },
            { key: "checkzfs_spool",               label: "repl_f_checkzfs_spool",               hint: "repl_h_checkzfs_spool",               def: "0" },
            { key: "checkzfs_spool_maxage",        label: "repl_f_checkzfs_spool_maxage",        hint: "repl_h_checkzfs_spool_maxage",        def: "87000" },
        ];
        simple.forEach(f => {
            const cell = h("div");
            cell.appendChild(h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t(f.label)));
            const input = h("input", { type: "text", className: "form-input", placeholder: f.def, value: v[f.key] ?? "" });
            // Empty input -> apply the default. This keeps the form tidy but
            // still produces a complete config on save.
            cfgInputs[f.key] = { get: () => {
                const val = input.value.trim();
                return val === "" ? f.def : val;
            } };
            cell.appendChild(input);
            if (f.hint) cell.appendChild(h("div", { style: "font-size:11px;color:var(--text-secondary);margin-top:3px" }, t(f.hint)));
            form.appendChild(cell);
        });
        cfgBody.appendChild(form);

        const cfgBtnRow = h("div", { style: "margin-top:15px;display:flex;gap:8px;flex-wrap:wrap" });
        const saveBtn = h("button", { className: "btn btn-primary" }, t("save"));
        saveBtn.onclick = async () => {
            const values = {};
            Object.keys(cfgInputs).forEach(k => { values[k] = cfgInputs[k].get(); });
            if (!values.target) { toast(t("repl_target_required"), "error"); return; }
            if (!values.source) { toast(t("repl_source_required"), "error"); return; }

            // Same-host pool overlap check: a replica on the same pool as
            // the source defeats the point of a replica (same vdevs, same
            // failure domain). Hard-block this on the frontend so the user
            // can fix the target dataset before we even hit the backend.
            // The backend repeats the check anyway as defence-in-depth.
            if (sameHost) {
                const targetPool = (values.target.split("/")[0] || "").trim();
                if (targetPool) {
                    let sourcePools = new Set();
                    try {
                        const td = await API.get("/api/replication/tagged-datasets?host=" +
                                                 encodeURIComponent(src.address) +
                                                 "&tag=" + encodeURIComponent(values.tag || "bashclub:zsync"));
                        (td.datasets || []).forEach(d => {
                            if (d.tagged && d.name) {
                                sourcePools.add(d.name.split("/")[0]);
                            }
                        });
                    } catch (_) { /* if the call fails, skip the soft check */ }
                    if (sourcePools.has(targetPool)) {
                        toast(t("repl_same_pool_block").replace("{pool}", targetPool), "error");
                        return;
                    }
                }
            }

            saveBtn.disabled = true;
            try {
                const r = await API.post("/api/replication/config" + qsPair, { values, source: src.address });
                if (r.success) toast(t("repl_config_saved"), "success");
                else toast(r.stderr || t("failed"), "error");
            } catch (e) { toast(e.message, "error"); }
            finally { saveBtn.disabled = false; }
        };
        cfgBtnRow.appendChild(saveBtn);

        const runBtn = h("button", { className: "btn btn-warning" }, t("repl_run_now"));
        runBtn.onclick = async () => {
            if (!confirm(t("repl_run_confirm"))) return;
            runBtn.disabled = true; runBtn.textContent = t("repl_running");
            try {
                const r = await API.post("/api/replication/run" + qsPair, { source: src.address });
                if (!r.success || !r.task_id) {
                    toast(r.error || t("repl_run_failed"), "error");
                    return;
                }
                toast(t("repl_run_started"), "info");
                // Poll the task until it finishes; refresh log along the way so
                // the user sees zsync progress even before the run is done.
                pollReplicationTask(r.task_id, {
                    onTick: () => refreshLog(),
                    onDone: async (rec) => {
                        const res = rec.result || {};
                        const cls = res.classification || (res.success ? "ok" : "error");
                        const exit = res.exit_code != null ? res.exit_code : "?";
                        const finished = res.finished_count != null ? res.finished_count : 0;
                        if (cls === "ok") {
                            toast(t("repl_run_ok") +
                                  (finished ? " — " + t("repl_run_finished_n").replace("{n}", String(finished)) : ""),
                                  "success");
                        } else if (cls === "warning") {
                            // bashclub-zsync's trailing checkzfs step routinely
                            // returns non-zero just to flag untagged source
                            // datasets. Replication itself was fine — say so
                            // clearly rather than scream "failed".
                            toast(t("repl_run_ok_with_warning")
                                    .replace("{n}", String(finished)),
                                  "warning");
                        } else {
                            // Pull the last log lines so the user sees WHY it
                            // failed (typically zfs recv refusing because the
                            // target dataset already exists).
                            let tail = "";
                            try {
                                const lr = await API.get("/api/replication/log" + qs + "&lines=30");
                                if (lr && lr.content) tail = lr.content;
                            } catch (_) { /* ignore */ }
                            const html = `<p><b>${escapeHtml(t("repl_run_failed"))}</b> (exit=${escapeHtml(String(exit))})</p>` +
                                         (res.summary ? `<p style="font-size:13px">${escapeHtml(res.summary)}</p>` : "") +
                                         (tail ? `<pre class="output" style="max-height:300px">${escapeHtml(tail.split("\n").slice(-30).join("\n"))}</pre>` : "") +
                                         `<p style="font-size:12px;color:var(--text-secondary)">${escapeHtml(t("repl_run_failed_hint"))}</p>`;
                            openModal(t("repl_run_failed"), html);
                        }
                        refreshLog();
                        runBtn.disabled = false; runBtn.textContent = t("repl_run_now");
                    },
                    onError: (msg) => {
                        toast(msg || t("repl_run_failed"), "error");
                        runBtn.disabled = false; runBtn.textContent = t("repl_run_now");
                    },
                });
            } catch (e) {
                toast(e.message, "error");
                runBtn.disabled = false; runBtn.textContent = t("repl_run_now");
            }
        };
        cfgBtnRow.appendChild(runBtn);
        cfgBody.appendChild(cfgBtnRow);

        // -- Step 5: Cron schedule ----------------------------------------
        const cronCard = h("div", { className: "card", style: "margin-top:16px" });
        cronCard.appendChild(h("div", { className: "card-header" }, "5. " + t("repl_cron_title")));
        const cronBody = h("div", { className: "card-body" });
        cronCard.appendChild(cronBody);
        configMount.appendChild(cronCard);

        cronBody.appendChild(h("p", { style: "font-size:12px;color:var(--text-secondary);margin-bottom:8px" },
            t("repl_cron_desc")));

        const cronStatusLine = h("div", { style: "margin-bottom:10px;font-size:13px" }, t("loading"));
        cronBody.appendChild(cronStatusLine);

        const cronPresetSel = h("select", { className: "form-input", style: "max-width:340px" });
        const cronCustomInput = h("input", { type: "text", className: "form-input", style: "max-width:240px;font-family:monospace", placeholder: "20 0-22 * * *" });
        const cronPreview = h("code", { style: "font-size:12px;color:var(--text-secondary)" }, "");

        // Presets are loaded from the backend response; fallback list mirrors
        // the bashclub default if the call fails.
        const fallbackPresets = [
            { id: "bashclub_default", label: "repl_cron_preset_default", schedule: "20 0-22 * * *" },
            { id: "every_15min", label: "repl_cron_preset_15min", schedule: "*/15 * * * *" },
            { id: "every_30min", label: "repl_cron_preset_30min", schedule: "*/30 * * * *" },
            { id: "hourly", label: "repl_cron_preset_hourly", schedule: "0 * * * *" },
            { id: "every_2h", label: "repl_cron_preset_2h", schedule: "0 */2 * * *" },
            { id: "every_6h", label: "repl_cron_preset_6h", schedule: "0 */6 * * *" },
            { id: "daily_0300", label: "repl_cron_preset_daily", schedule: "0 3 * * *" },
        ];

        const buildPresets = (presets) => {
            cronPresetSel.innerHTML = "";
            (presets || fallbackPresets).forEach(p => {
                cronPresetSel.appendChild(h("option", { value: p.schedule, "data-id": p.id }, t(p.label) + " — " + p.schedule));
            });
            cronPresetSel.appendChild(h("option", { value: "__custom__" }, t("repl_cron_custom")));
        };
        buildPresets(fallbackPresets);

        const cronRow1 = h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px" }, [
            h("label", { style: "font-size:12px;color:var(--text-secondary);min-width:90px" }, t("repl_cron_preset") + ":"),
            cronPresetSel,
        ]);
        const cronRow2 = h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px" }, [
            h("label", { style: "font-size:12px;color:var(--text-secondary);min-width:90px" }, t("repl_cron_expr") + ":"),
            cronCustomInput,
            cronPreview,
        ]);
        cronBody.appendChild(cronRow1);
        cronBody.appendChild(cronRow2);

        const updatePreview = () => {
            const expr = cronPresetSel.value === "__custom__" ? cronCustomInput.value.trim() : cronPresetSel.value;
            cronPreview.textContent = expr ? ("→ " + expr + " bashclub-zsync -c " + (status.config_path || "/etc/bashclub/" + (src.address || "").replace(/[^A-Za-z0-9._-]/g, "_") + ".conf")) : "";
        };
        cronPresetSel.onchange = () => {
            cronCustomInput.value = cronPresetSel.value === "__custom__" ? cronCustomInput.value : cronPresetSel.value;
            updatePreview();
        };
        cronCustomInput.oninput = updatePreview;

        const cronBtnRow = h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:8px" });
        const cronSaveBtn = h("button", { className: "btn btn-primary" }, t("repl_cron_apply"));
        const cronRemoveBtn = h("button", { className: "btn btn-danger" }, t("repl_cron_remove"));
        cronBtnRow.appendChild(cronSaveBtn);
        cronBtnRow.appendChild(cronRemoveBtn);
        cronBody.appendChild(cronBtnRow);

        async function refreshCron() {
            cronStatusLine.textContent = t("loading");
            try {
                const r = await API.get("/api/replication/cron" + qsPair);
                buildPresets(r.presets);
                if (r.installed && r.entry) {
                    cronStatusLine.innerHTML = "";
                    cronStatusLine.appendChild(h("span", { className: "badge badge-success", style: "margin-right:8px" }, t("repl_cron_active")));
                    cronStatusLine.appendChild(h("code", { style: "font-size:12px" }, r.entry.raw));
                    // Pre-select matching preset, else custom
                    let matched = false;
                    for (const opt of cronPresetSel.options) {
                        if (opt.value === r.entry.schedule) { opt.selected = true; matched = true; break; }
                    }
                    if (!matched) {
                        cronPresetSel.value = "__custom__";
                        cronCustomInput.value = r.entry.schedule;
                    } else {
                        cronCustomInput.value = r.entry.schedule;
                    }
                } else {
                    cronStatusLine.innerHTML = "";
                    cronStatusLine.appendChild(h("span", { className: "badge badge-warning" }, t("repl_cron_inactive")));
                    cronCustomInput.value = cronPresetSel.value === "__custom__" ? "" : cronPresetSel.value;
                }
                updatePreview();
            } catch (e) {
                cronStatusLine.textContent = e.message || "";
            }
        }

        cronSaveBtn.onclick = async () => {
            const expr = cronPresetSel.value === "__custom__" ? cronCustomInput.value.trim() : cronPresetSel.value;
            if (!expr || expr.split(/\s+/).length !== 5) {
                toast(t("repl_cron_invalid"), "error"); return;
            }
            cronSaveBtn.disabled = true;
            try {
                const r = await API.post("/api/replication/cron" + qsPair, { schedule: expr, source: src.address });
                if (r.success) { toast(t("repl_cron_saved"), "success"); refreshCron(); }
                else toast(r.error || r.stderr || t("failed"), "error");
            } catch (e) { toast(e.message, "error"); }
            finally { cronSaveBtn.disabled = false; }
        };

        cronRemoveBtn.onclick = async () => {
            if (!confirm(t("repl_cron_remove_confirm"))) return;
            cronRemoveBtn.disabled = true;
            try {
                const r = await API.del("/api/replication/cron" + qsPair, {});
                if (r.success) { toast(t("repl_cron_removed"), "success"); refreshCron(); }
                else toast(r.stderr || t("failed"), "error");
            } catch (e) { toast(e.message, "error"); }
            finally { cronRemoveBtn.disabled = false; }
        };

        refreshCron();

        // -- Step 6: checkzfs status (replication health overview) -------
        const ckCard = h("div", { className: "card", style: "margin-top:16px" });
        const ckRefreshBtn = h("button", { className: "btn btn-sm" }, t("refresh"));
        const ckHeader = h("div", { className: "card-header" }, [h("span", {}, "6. " + t("repl_checkzfs_title")), ckRefreshBtn]);
        ckCard.appendChild(ckHeader);
        const ckBody = h("div", { className: "card-body" });
        ckBody.appendChild(h("p", { style: "font-size:12px;color:var(--text-secondary);margin-bottom:8px" },
            t("repl_checkzfs_desc").replace("{src}", src.name || src.address).replace("{tgt}", tgt.name || tgt.address)));
        const ckSummary = h("div", { style: "margin-bottom:8px;font-size:13px" });
        const ckTableWrap = h("div", { style: "max-height:340px;overflow:auto;border:1px solid var(--border);border-radius:4px;background:var(--bg-primary)" }, t("loading"));
        ckBody.appendChild(ckSummary);
        ckBody.appendChild(ckTableWrap);
        ckCard.appendChild(ckBody);
        logMount.appendChild(ckCard);

        // Filter toggle: show only datasets that actually have a replica
        const ckFilterWrap = h("label", { style: "display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;margin-left:8px" });
        const ckFilterCb = h("input", { type: "checkbox", checked: true });
        ckFilterWrap.appendChild(ckFilterCb);
        ckFilterWrap.appendChild(h("span", {}, t("repl_ck_only_replicated")));
        ckSummary.appendChild(ckFilterWrap);

        let ckLastRows = [];

        const stripSourcePrefix = (s) => {
            // checkzfs prints "1.2.3.4#dataset". Drop the "<ip>#" prefix for readability.
            const idx = (s || "").indexOf("#");
            return idx >= 0 ? s.slice(idx + 1) : (s || "");
        };

        const renderCkTable = () => {
            const onlyRepl = ckFilterCb.checked;
            // Group rows by their full source spec ("<ip>#<dataset>"). When the
            // filter is on, keep only groups that contain at least one row with
            // a non-empty replica column. Within a group, render the row with
            // a replica first (it carries the meaningful timestamp).
            const groups = new Map();
            (ckLastRows || []).forEach(row => {
                const key = row.source || "";
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(row);
            });
            const filteredKeys = [];
            groups.forEach((rows, key) => {
                if (onlyRepl) {
                    if (rows.some(r => r.replica && r.replica.length)) filteredKeys.push(key);
                } else {
                    filteredKeys.push(key);
                }
            });

            if (!filteredKeys.length) {
                ckTableWrap.innerHTML = `<p class="muted" style="padding:10px">${escapeHtml(onlyRepl ? t("repl_ck_no_replicas") : t("repl_checkzfs_empty"))}</p>`;
                return;
            }

            const table = h("table", { className: "data-table", style: "margin:0;font-size:12px;width:100%" });
            const thead = h("thead", {}, h("tr", {}, [
                h("th", { style: "width:70px" }, t("repl_ck_status")),
                h("th", {}, t("repl_ck_source")),
                h("th", {}, t("repl_ck_replica")),
                h("th", {}, t("repl_ck_snapshot")),
                h("th", { style: "width:90px;text-align:right" }, t("repl_ck_age")),
                h("th", { style: "width:60px;text-align:right" }, t("repl_ck_count")),
                h("th", {}, t("repl_ck_message")),
            ]));
            table.appendChild(thead);
            const tbody = h("tbody");

            filteredKeys.forEach(key => {
                const rows = groups.get(key);
                // Sort: rows WITH replica first, source-only row second.
                rows.sort((a, b) => (b.replica ? 1 : 0) - (a.replica ? 1 : 0));
                rows.forEach((row, i) => {
                    const stCls = row.status === "ok" ? "badge-success"
                                : row.status === "warn" ? "badge-warning"
                                : row.status === "crit" ? "badge-danger" : "badge-secondary";
                    const stLabel = (row.status || "").toUpperCase();
                    const trStyle = i === 0
                        ? "border-top:1px solid var(--border)"
                        : "background:var(--bg-secondary,rgba(255,255,255,0.02))";
                    const dsCell = stripSourcePrefix(row.source);
                    const tr = h("tr", { style: trStyle }, [
                        h("td", {}, h("span", { className: "badge " + stCls, style: "min-width:48px;text-align:center;display:inline-block" }, stLabel)),
                        h("td", { style: "font-family:monospace;font-size:11px;word-break:break-all" }, dsCell),
                        h("td", { style: "font-family:monospace;font-size:11px;word-break:break-all;color:" + (row.replica ? "var(--success)" : "var(--text-secondary)") },
                            row.replica || "—"),
                        h("td", { style: "font-family:monospace;font-size:11px;word-break:break-all" }, row.snapshot || "—"),
                        h("td", { style: "text-align:right;white-space:nowrap" }, row.age || "—"),
                        h("td", { style: "text-align:right" }, row.count || "0"),
                        h("td", { style: "font-size:11px;color:var(--text-secondary)" }, row.message || ""),
                    ]);
                    tbody.appendChild(tr);
                });
            });

            table.appendChild(tbody);
            ckTableWrap.innerHTML = "";
            ckTableWrap.appendChild(table);
        };

        ckFilterCb.onchange = renderCkTable;

        async function refreshCheckzfs() {
            ckTableWrap.innerHTML = loading();
            // Keep the toggle but reset the pill summary
            const oldPills = ckSummary.querySelectorAll(".badge");
            oldPills.forEach(n => n.remove());
            try {
                const r = await API.get("/api/replication/checkzfs" + qs + "&source=" + encodeURIComponent(src.address));
                if (r.error) {
                    ckTableWrap.innerHTML = `<p class="muted" style="padding:10px">${escapeHtml(r.error)}</p>`;
                    return;
                }
                const s = r.summary || {};
                const mkPill = (label, n, cls) => h("span", { className: "badge " + cls, style: "margin-right:6px" }, label + ": " + (n || 0));
                ckSummary.insertBefore(mkPill("CRIT", s.crit, "badge-danger"), ckFilterWrap);
                ckSummary.insertBefore(mkPill("WARN", s.warn, "badge-warning"), ckSummary.firstChild);
                ckSummary.insertBefore(mkPill("OK",   s.ok,   "badge-success"), ckSummary.firstChild);
                ckLastRows = r.rows || [];
                renderCkTable();
            } catch (e) { ckTableWrap.innerHTML = `<p class="muted" style="padding:10px">${escapeHtml(e.message || "")}</p>`; }
        }
        ckRefreshBtn.onclick = refreshCheckzfs;
        refreshCheckzfs();

        // -- Step 7: Log --------------------------------------------------
        const logCard = h("div", { className: "card", style: "margin-top:16px" });
        const refreshBtn = h("button", { className: "btn btn-sm" }, t("refresh"));
        const logHeader = h("div", { className: "card-header" }, [h("span", {}, "7. " + t("repl_log_title")), refreshBtn]);
        logCard.appendChild(logHeader);
        const logBody = h("div", { className: "card-body" });
        const logPre = h("pre", { style: "background:var(--bg-primary);color:var(--text-primary);padding:10px;border-radius:4px;max-height:400px;overflow:auto;font-size:12px;white-space:pre-wrap" }, t("loading"));
        logBody.appendChild(logPre);
        logCard.appendChild(logBody);
        logMount.appendChild(logCard);

        async function refreshLog() {
            try {
                const r = await API.get("/api/replication/log" + qs + "&lines=300");
                logPre.textContent = r.present ? r.content : t("repl_log_empty");
            } catch (e) { logPre.textContent = e.message || ""; }
        }
        refreshBtn.onclick = refreshLog;
        refreshLog();
    }
}


// -- Disaster Recovery -----------------------------------------------------
//
// Single-purpose view: send a replica back to a (rebuilt) source host
// via "zfs send -R | ssh source zfs recv". File-level browsing of a
// replica snapshot is intentionally left out -- the existing Snapshots
// view can mount and browse any snapshot, including replica ones, so
// duplicating that here would only fragment the UX.
//
// (gtype, vmid) from a replica/source dataset name, mirrors dr.guest_ref_from_dataset.
function _guestRefFromDataset(ds) {
    const m = /(?:^|\/)(vm|subvol|base|basevol)-(\d+)-disk-\d+/.exec(ds || "");
    if (!m) return null;
    return { gtype: (m[1] === "subvol" || m[1] === "basevol") ? "lxc" : "qemu", vmid: m[2] };
}

async function viewDR() {
    setContent(loading());
    let pairs, hosts;
    try {
        [pairs, hosts] = await Promise.all([
            API.get("/api/dr/replicas"),
            API.get("/api/hosts"),
        ]);
    } catch (e) {
        setContent(h("p", { className: "muted" }, e.message || "Failed to load")); return;
    }
    const allPairs = pairs.pairs || [];

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("dr_title")),
        h("p", {}, t("dr_subtitle")),
    ]));

    if (!allPairs.length) {
        container.appendChild(h("div", { className: "card" },
            h("div", { className: "card-body" }, t("dr_no_replicas"))));
        setContent(container); return;
    }

    // -- Card 1: pick a replica pair -------------------------------------
    const pickCard = h("div", { className: "card" });
    pickCard.appendChild(h("div", { className: "card-header" }, "1. " + t("dr_pick_replica")));
    const pickBody = h("div", { className: "card-body" });
    pickCard.appendChild(pickBody);
    container.appendChild(pickCard);

    const pairSel = h("select", { className: "form-input", style: "width:100%" }, [
        h("option", { value: "" }, "— " + t("repl_choose") + " —"),
        ...allPairs.map((p, i) => {
            const label = (p.host_name || p.host_address) +
                          ":" + p.target +
                          " ⇐ " + p.source;
            return h("option", { value: String(i) }, label);
        }),
    ]);
    pickBody.appendChild(h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("dr_pick_replica_label")));
    pickBody.appendChild(pairSel);
    pickBody.appendChild(h("p", { style: "font-size:12px;color:var(--text-secondary);margin-top:8px" }, t("dr_pick_replica_hint")));

    // Mount point for the per-replica content
    const flowMount = h("div");
    container.appendChild(flowMount);

    setContent(container);

    pairSel.onchange = () => renderForPair();

    async function renderForPair() {
        flowMount.innerHTML = "";
        const idx = parseInt(pairSel.value);
        if (isNaN(idx)) return;
        const pair = allPairs[idx];

        // Resolve target + source host objects from the hosts list. The
        // target is identified by address (always known); the source is
        // looked up by extracted IP if present in hosts, else falls back
        // to a stub built from the config's source field.
        const targetHost = hosts.find(h => h.address === pair.host_address) ||
                           { address: pair.host_address, name: pair.host_name };
        const srcIp = pair.source_ip;
        const sourceHost = hosts.find(h => h.address === srcIp);

        // Load the replica subtree datasets
        flowMount.innerHTML = loading();
        let dsResp;
        try {
            dsResp = await API.get("/api/dr/datasets?host=" + encodeURIComponent(pair.host_address) +
                                   "&root=" + encodeURIComponent(pair.target));
        } catch (e) {
            flowMount.innerHTML = `<p class="muted">${escapeHtml(e.message || "")}</p>`; return;
        }
        flowMount.innerHTML = "";
        if (dsResp.error) {
            flowMount.appendChild(h("p", { className: "muted" }, dsResp.error)); return;
        }
        const datasets = dsResp.datasets || [];

        // -- Card 2: pick replicated dataset ----------------------------
        const actCard = h("div", { className: "card", style: "margin-top:16px" });
        actCard.appendChild(h("div", { className: "card-header" }, "2. " + t("dr_dataset")));
        const actBody = h("div", { className: "card-body" });
        actCard.appendChild(actBody);
        flowMount.appendChild(actCard);

        const dsSel = h("select", { className: "form-input", style: "width:100%" }, [
            h("option", { value: "" }, "— " + t("repl_choose") + " —"),
            ...datasets.map(d => h("option", { value: d.name },
                d.name + "  (" + d.type + ", " + d.used + ")")),
        ]);
        actBody.appendChild(dsSel);
        actBody.appendChild(h("p", { style: "font-size:11px;color:var(--text-secondary);margin-top:6px" }, t("dr_dataset_hint")));

        // Mount point for the reverse-sync card (re-rendered when dataset changes)
        const reverseMount = h("div");
        flowMount.appendChild(reverseMount);

        dsSel.onchange = () => {
            reverseMount.innerHTML = "";
            if (dsSel.value) renderReverse();
        };

        function renderReverse() {
            const ds = dsSel.value;
            if (!ds) { toast(t("dr_pick_dataset_first"), "warning"); return; }

            const card = h("div", { className: "card", style: "margin-top:16px" });
            card.appendChild(h("div", { className: "card-header" }, "3. " + t("dr_reverse_title")));
            // (action picker was removed -- reverse-sync is the only DR
            // flow now; file browsing happens via the Snapshots view.)
            const body = h("div", { className: "card-body" });
            card.appendChild(body);
            reverseMount.appendChild(card);

            body.appendChild(h("p", { style: "font-size:12px;color:var(--text-secondary);margin-bottom:10px" },
                t("dr_reverse_intro").replace("{ds}", ds)));
            body.appendChild(h("div", { style: "font-size:12px;color:var(--warning);background:rgba(210,153,34,0.08);border:1px solid var(--warning);border-radius:6px;padding:8px;margin-bottom:10px" },
                t("dr_reverse_disk_only_note")));

            // Default source dataset = strip replica root
            const defaultSrcDs = ds.startsWith(pair.target + "/")
                ? ds.substring(pair.target.length + 1) : "";

            const grid = h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:8px" });
            // Source target host dropdown — pre-fill with the original
            // source IP, but allow changing (rebuilt host might have a
            // different address).
            const srcHostSel = h("select", { className: "form-input" }, [
                h("option", { value: "__custom__" }, t("dr_reverse_custom_target") + " …"),
                ...hosts.map(h2 => h("option", { value: h2.address },
                    (h2.name || h2.address) + " (" + h2.address + ")")),
            ]);
            if (sourceHost) srcHostSel.value = sourceHost.address;
            else srcHostSel.value = "__custom__";

            const customAddr = h("input", { type: "text", className: "form-input", placeholder: srcIp || "192.0.2.1", value: srcIp || "" });
            const customPort = h("input", { type: "number", className: "form-input", placeholder: "22", value: "22", style: "max-width:100px" });
            const customUser = h("input", { type: "text", className: "form-input", placeholder: "root", value: "root", style: "max-width:120px" });

            const customRow = h("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, [
                customAddr, customPort, customUser,
            ]);
            customRow.style.display = srcHostSel.value === "__custom__" ? "flex" : "none";

            srcHostSel.onchange = () => {
                customRow.style.display = srcHostSel.value === "__custom__" ? "flex" : "none";
            };

            const dsInput = h("input", { type: "text", className: "form-input",
                value: defaultSrcDs, placeholder: defaultSrcDs || "rpool/data/subvol-..." });

            grid.appendChild(h("div", {}, [
                h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("dr_reverse_target_host")),
                srcHostSel,
                h("div", { style: "margin-top:6px" }, customRow),
            ]));
            grid.appendChild(h("div", {}, [
                h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("dr_reverse_target_dataset")),
                dsInput,
                h("div", { style: "font-size:11px;color:var(--text-secondary);margin-top:3px" }, t("dr_reverse_target_dataset_hint")),
            ]));
            body.appendChild(grid);

            // Pre-flight: does the destination still exist on the source with
            // snapshots? Then a reverse sync would fail / destroy live data.
            const preflight = h("div", { style: "margin-top:8px;font-size:12px" });
            body.appendChild(preflight);
            let preflightState = null;
            const runPreflight = async () => {
                preflightState = null;
                preflight.innerHTML = "";
                if (srcHostSel.value === "__custom__") {
                    preflight.appendChild(h("span", { className: "muted" }, t("dr_pf_custom")));
                    return;
                }
                const sds = dsInput.value.trim();
                if (!sds) return;
                preflight.appendChild(h("span", { className: "muted" }, t("dr_pf_checking")));
                let r;
                try {
                    r = await API.get("/api/dr/reverse-precheck?host=" + encodeURIComponent(srcHostSel.value) +
                                      "&dataset=" + encodeURIComponent(sds));
                } catch (e) { preflight.innerHTML = ""; return; }
                preflight.innerHTML = "";
                if (!r || r.unavailable || r.error) return;
                preflightState = r;
                if (!r.exists) {
                    preflight.appendChild(h("span", { style: "color:var(--success)" }, "✓ " + t("dr_pf_empty")));
                } else if (r.snapshot_count > 0) {
                    preflight.appendChild(h("div", { style: "color:var(--danger);background:rgba(248,81,73,0.08);border:1px solid var(--danger);border-radius:6px;padding:8px" },
                        "✗ " + t("dr_pf_exists_snaps").replace("{n}", r.snapshot_count)));
                } else {
                    preflight.appendChild(h("div", { style: "color:var(--warning)" }, "⚠ " + t("dr_pf_exists_nosnap")));
                }
            };
            dsInput.addEventListener("change", runPreflight);
            srcHostSel.addEventListener("change", runPreflight);
            runPreflight();

            // Snapshot picker (default: newest)
            const snapRow = h("div", { style: "margin-top:12px" });
            snapRow.appendChild(h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("dr_reverse_snapshot")));
            const revSnapSel = h("select", { className: "form-input" }, h("option", { value: "" }, t("loading")));
            snapRow.appendChild(revSnapSel);
            snapRow.appendChild(h("div", { style: "font-size:11px;color:var(--text-secondary);margin-top:3px" }, t("dr_reverse_snapshot_hint")));
            body.appendChild(snapRow);

            (async () => {
                try {
                    const sr = await API.get("/api/dr/snapshots?host=" + encodeURIComponent(pair.host_address) +
                                             "&dataset=" + encodeURIComponent(ds));
                    const snaps = sr.snapshots || [];
                    revSnapSel.innerHTML = "";
                    revSnapSel.appendChild(h("option", { value: "" }, t("dr_reverse_newest_default")));
                    snaps.forEach(s => {
                        const dt = new Date(s.creation_ts * 1000).toLocaleString();
                        revSnapSel.appendChild(h("option", { value: s.name.split("@")[1] }, s.name.split("@")[1] + "  ·  " + dt));
                    });
                } catch (e) {
                    revSnapSel.innerHTML = "";
                    revSnapSel.appendChild(h("option", { value: "" }, e.message || ""));
                }
            })();

            // Force checkbox (zfs recv -F)
            const forceCb = h("input", { type: "checkbox" });
            const forceLabel = h("label", { style: "display:flex;align-items:flex-start;gap:8px;padding:10px;background:rgba(220,53,69,0.08);border:1px solid var(--danger);border-radius:6px;cursor:pointer;margin-top:12px" }, [
                forceCb,
                h("div", {}, [
                    h("div", { style: "font-weight:600;color:var(--danger)" }, t("dr_reverse_force_label")),
                    h("div", { style: "font-size:12px;color:var(--text-secondary);margin-top:3px" }, t("dr_reverse_force_hint")),
                ]),
            ]);
            body.appendChild(forceLabel);

            // Rebuilt destination = new SSH host key -> refresh known_hosts on
            // the sending host, else StrictHostKeyChecking aborts. Default on,
            // because reverse-sync targets a rebuilt/recovered host by design.
            const rkCb = h("input", { type: "checkbox", checked: "checked" });
            const rkLabel = h("label", { style: "display:flex;align-items:flex-start;gap:8px;padding:10px;background:var(--bg-secondary,rgba(120,120,120,0.08));border:1px solid var(--border,#333);border-radius:6px;cursor:pointer;margin-top:10px" }, [
                rkCb,
                h("div", {}, [
                    h("div", { style: "font-weight:600" }, t("dr_reverse_refreshkey_label")),
                    h("div", { style: "font-size:12px;color:var(--text-secondary);margin-top:3px" }, t("dr_reverse_refreshkey_hint")),
                ]),
            ]);
            body.appendChild(rkLabel);

            const runBtn = h("button", { className: "btn btn-warning", style: "margin-top:12px" }, t("dr_reverse_start"));
            const statusBlock = h("div", { style: "margin-top:12px" });
            body.appendChild(runBtn);
            body.appendChild(statusBlock);

            runBtn.onclick = async () => {
                const useCustom = srcHostSel.value === "__custom__";
                const srcAddr = useCustom ? customAddr.value.trim() : srcHostSel.value;
                const srcPort = useCustom ? parseInt(customPort.value) || 22
                              : (hosts.find(h2 => h2.address === srcHostSel.value) || {}).port || 22;
                const srcUser = useCustom ? customUser.value.trim()
                              : (hosts.find(h2 => h2.address === srcHostSel.value) || {}).user || "root";
                const srcDs = dsInput.value.trim();
                if (!srcAddr || !srcDs) { toast(t("dr_reverse_missing"), "error"); return; }

                // Live-data guard: the destination still exists with snapshots,
                // so a reverse sync would fail (and is only for a lost source).
                if (preflightState && preflightState.exists && preflightState.snapshot_count > 0) {
                    if (!confirm(t("dr_pf_confirm").replace("{n}", preflightState.snapshot_count))) return;
                }

                // New host key: show what the destination presents now and
                // let the user compare it with the destination's console
                // before anything is trusted. Only that fingerprint is sent.
                let acceptedFp = null;
                if (rkCb.checked) {
                    let scan;
                    try {
                        scan = await API.post("/api/dr/scan-host-key?host=" + encodeURIComponent(pair.host_address),
                                              { address: srcAddr, port: srcPort });
                    } catch (e) { toast(t("dr_hostkey_scan_failed") + " " + (e.message || ""), "error"); return; }
                    const keys = (scan && scan.keys) || [];
                    if (!keys.length) { toast(t("dr_hostkey_scan_failed"), "error"); return; }
                    const pick = keys.find(k => k.type === "ssh-ed25519") || keys[0];
                    const file = pick.type === "ssh-ed25519" ? "ssh_host_ed25519_key.pub"
                               : pick.type.startsWith("ecdsa") ? "ssh_host_ecdsa_key.pub" : "ssh_host_rsa_key.pub";
                    const msg = t("dr_hostkey_confirm")
                        .replace("{h}", srcAddr + ":" + srcPort)
                        .replace("{type}", pick.type)
                        .replace("{fp}", pick.fingerprint)
                        .replace("{cmd}", "ssh-keygen -lf /etc/ssh/" + file);
                    if (!confirm(msg)) return;
                    acceptedFp = pick.fingerprint;
                }

                const force = forceCb.checked;
                const phrase = t("dr_reverse_confirm")
                    .replace("{snap}", revSnapSel.value || t("dr_reverse_newest"))
                    .replace("{src}", ds)
                    .replace("{dst}", srcUser + "@" + srcAddr + ":" + srcDs)
                    + (force ? "\n\n" + t("dr_reverse_force_warn").replace("{ds}", srcDs) : "");
                if (!confirm(phrase)) return;

                runBtn.disabled = true;
                statusBlock.innerHTML = "";
                statusBlock.appendChild(h("p", { className: "muted" }, t("dr_reverse_starting")));

                let kickoff;
                try {
                    kickoff = await API.post("/api/dr/reverse-sync?host=" + encodeURIComponent(pair.host_address), {
                        replica_dataset: ds,
                        replica_root: pair.target,
                        source_address: srcAddr,
                        source_port: srcPort,
                        source_user: srcUser,
                        source_dataset: srcDs,
                        snapshot: revSnapSel.value || null,
                        force: force,
                        refresh_host_key: !!acceptedFp,
                        accepted_fingerprint: acceptedFp,
                    });
                } catch (e) {
                    statusBlock.innerHTML = "";
                    statusBlock.appendChild(h("p", { className: "muted" }, e.message || ""));
                    runBtn.disabled = false; return;
                }
                if (!kickoff || !kickoff.task_id) {
                    statusBlock.innerHTML = "";
                    statusBlock.appendChild(h("p", { className: "muted" }, kickoff.error || "no task id"));
                    runBtn.disabled = false; return;
                }
                toast(t("dr_reverse_running_bg"), "info");

                statusBlock.innerHTML = "";
                const progressP = h("p", { className: "muted", style: "font-family:monospace;font-size:12px" }, "…");
                statusBlock.appendChild(progressP);

                // Reuse the replication task poller (same registry)
                pollReplicationTask(kickoff.task_id, {
                    onTick: (rec) => {
                        progressP.textContent = rec.progress || "…";
                    },
                    onDone: (rec) => {
                        const res = rec.result || {};
                        progressP.textContent = "";
                        if (res.success) {
                            toast(t("dr_reverse_ok"), "success");
                            statusBlock.appendChild(h("p", {}, "✅ " + t("dr_reverse_ok")));
                        } else {
                            const tail = res.log_tail ? `<pre class="output" style="max-height:240px;font-size:11px">${escapeHtml(res.log_tail)}</pre>` : "";
                            const warnBox = (msg) => `<div style="color:var(--warning);background:rgba(210,153,34,0.08);border:1px solid var(--warning);border-radius:6px;padding:8px;margin-bottom:8px">${escapeHtml(msg)}</div>`;
                            let hint = "";
                            if (res.host_key_mismatch) {
                                hint = warnBox(t("dr_hostkey_mismatch")
                                    .replace("{fp}", res.accepted_fingerprint || "")
                                    .replace("{seen}", (res.scanned || []).map(k => k.type + " " + k.fingerprint).join(", ") || "—"));
                            } else if (res.host_key_error) {
                                hint = warnBox(t("dr_reverse_failed_hostkey"));
                            } else if (/destination has snapshots|must destroy them/i.test(res.log_tail || "")) {
                                hint = warnBox(t("dr_reverse_failed_snapshots"));
                            }
                            openModal(t("dr_reverse_failed"), `${hint}<p>${escapeHtml(t("dr_reverse_failed_intro"))} (exit=${escapeHtml(String(res.exit_code))})</p>${tail}`);
                        }
                        runBtn.disabled = false;
                    },
                    onError: (msg) => {
                        toast(msg || t("failed"), "error");
                        runBtn.disabled = false;
                    },
                });
            };

            // -- Card 4: restore the guest config from a host-config backup --
            const gref = _guestRefFromDataset(ds);
            const gcCard = h("div", { className: "card", style: "margin-top:16px" });
            gcCard.appendChild(h("div", { className: "card-header" }, "4. " + t("dr_gc_title")));
            const gcBody = h("div", { className: "card-body" });
            gcCard.appendChild(gcBody);
            reverseMount.appendChild(gcCard);
            gcBody.appendChild(h("p", { style: "font-size:12px;color:var(--text-secondary);margin-bottom:10px" }, t("dr_gc_intro")));

            if (!gref) {
                gcBody.appendChild(h("p", { className: "muted" }, t("dr_gc_no_vmid")));
            } else {
                const typeLabel = gref.gtype === "lxc" ? "LXC" : "VM";
                gcBody.appendChild(h("div", { style: "margin-bottom:10px" }, [
                    h("span", { className: "stat-label" }, t("dr_gc_guest") + ": "),
                    h("strong", {}, `${typeLabel} ${gref.vmid}`),
                ]));

                const gcHostSel = h("select", { className: "form-input" },
                    hosts.map(h2 => h("option", { value: h2.address }, (h2.name || h2.address) + " (" + h2.address + ")")));
                if (sourceHost) gcHostSel.value = sourceHost.address;
                const backupSel = h("select", { className: "form-input" }, h("option", { value: "" }, t("loading")));

                const loadBackups = async () => {
                    backupSel.innerHTML = ""; backupSel.appendChild(h("option", { value: "" }, t("loading")));
                    try {
                        const rb = await API.get("/api/host-backup/list?host=" + encodeURIComponent(gcHostSel.value));
                        const bs = rb.backups || [];
                        backupSel.innerHTML = "";
                        if (!bs.length) { backupSel.appendChild(h("option", { value: "" }, t("dr_gc_no_backups"))); return; }
                        bs.forEach(b => backupSel.appendChild(h("option", { value: b.filename }, b.filename)));
                    } catch (e) { backupSel.innerHTML = ""; backupSel.appendChild(h("option", { value: "" }, e.message || "")); }
                };
                gcHostSel.onchange = loadBackups;
                loadBackups();

                gcBody.appendChild(h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:10px" }, [
                    h("div", {}, [h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("dr_gc_host")), gcHostSel]),
                    h("div", {}, [h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, t("dr_gc_backup")), backupSel]),
                ]));

                const pre = h("pre", { className: "output", style: "max-height:240px;font-size:11px;margin-top:10px;display:none;white-space:pre-wrap" });
                const previewBtn = h("button", { className: "btn btn-sm", style: "margin-top:8px" }, t("dr_gc_preview"));
                previewBtn.onclick = async () => {
                    if (!backupSel.value) { toast(t("dr_gc_pick_backup"), "warning"); return; }
                    pre.style.display = "block"; pre.textContent = t("loading");
                    try {
                        const r = await API.get(`/api/dr/guest-config?host=${encodeURIComponent(gcHostSel.value)}&file=${encodeURIComponent(backupSel.value)}&gtype=${gref.gtype}&vmid=${gref.vmid}`);
                        pre.textContent = r.found ? (r.content || "") : t("dr_gc_not_in_backup");
                    } catch (e) { pre.textContent = e.message || ""; }
                };
                gcBody.appendChild(previewBtn);
                gcBody.appendChild(pre);

                const overwriteCb = h("input", { type: "checkbox" });
                gcBody.appendChild(h("label", { style: "display:flex;align-items:center;gap:8px;margin-top:10px;cursor:pointer" },
                    [overwriteCb, h("span", { style: "font-size:13px" }, t("dr_gc_overwrite"))]));

                const gcStatus = h("div", { style: "margin-top:8px" });
                const restoreBtn = h("button", { className: "btn btn-primary", style: "margin-top:10px" }, t("dr_gc_restore"));
                restoreBtn.onclick = async () => {
                    if (!backupSel.value) { toast(t("dr_gc_pick_backup"), "warning"); return; }
                    if (!confirm(t("dr_gc_confirm").replace("{g}", `${typeLabel} ${gref.vmid}`).replace("{h}", gcHostSel.value))) return;
                    restoreBtn.disabled = true; gcStatus.innerHTML = "";
                    try {
                        const r = await API.post("/api/dr/restore-guest-config", {
                            host: gcHostSel.value, file: backupSel.value,
                            gtype: gref.gtype, vmid: gref.vmid, force: overwriteCb.checked,
                        });
                        if (r.success) { toast(t("dr_gc_ok"), "success"); gcStatus.appendChild(h("p", {}, "✅ " + (r.dest || ""))); }
                        else if (r.exists) { toast(t("dr_gc_exists"), "error"); }
                        else { toast(r.error || t("failed"), "error"); }
                    } catch (e) { toast(e.message || t("failed"), "error"); }
                    finally { restoreBtn.disabled = false; }
                };
                gcBody.appendChild(restoreBtn);
                gcBody.appendChild(gcStatus);
            }
        }
    }
}


// -- Config Restore (from a host-config backup onto a fresh PVE) -----------
const _CR_CATS = ["guests", "network", "storage", "apt", "access", "ssh", "firewall", "jobs", "other", "info"];

// Where does every guest's data live, and how current are its copies?
// Correlated by ZFS snapshot guid: a guid survives send/recv, so datasets
// sharing guids are the same lineage regardless of their names or pools, and
// the host holding the newest snapshot is the source.
// Status pill for one replica, the twin of _backupBadge -- the two columns
// stand side by side and should be readable the same way, at a glance.
//
// The verdict is in_sync, which the backend already computes label-aware:
// snapshot labels the copy is configured never to receive (frequent, usually)
// do not count as missing, so a healthy filtered replica stays green instead of
// permanently showing a gap it was never meant to close.
function _replicaBadge(copy) {
    const missing = copy.missing_from_source || 0;
    const ok = copy.in_sync !== undefined ? copy.in_sync : missing === 0;
    const parts = [ok ? t("inv_repl_in_sync") : t("inv_repl_behind", String(missing))];
    if (copy.lag_seconds != null) parts.push(t("inv_behind") + " " + _formatAge(copy.lag_seconds));
    if ((copy.excluded_labels || []).length) {
        parts.push(t("inv_not_replicated") + ": " + copy.excluded_labels.join(", "));
    }
    return h("span", {
        className: "badge " + (ok ? "badge-online" : "badge-warning"),
        title: parts.join(" · "),
        style: "font-weight:700",
    }, ok ? "✓" : "⚠");
}

// Collect the overview's data as a background task and resolve with the matrix.
//
// This used to be one blocking GET. On a real estate the inventory alone takes
// minutes and the per-storage backup calls add more, while gunicorn cuts the
// request at 300s and answers with an HTML error page -- which this code then
// tried to parse as JSON, producing "Unexpected token '<'". A higher timeout
// would only move the cliff, so the work runs off the request thread now and
// reports progress while it does.
async function _collectInventory(host, onProgress) {
    const start = await API.post("/api/inventory/matrix", { host: host || "" });
    if (!start || !start.task_id) throw new Error((start && start.error) || t("failed"));
    return await new Promise((resolve, reject) => {
        pollReplicationTask(start.task_id, {
            onTick: rec => { if (onProgress) onProgress(rec.progress || ""); },
            onDone: rec => resolve(rec.result || {}),
            onError: msg => reject(new Error(msg)),
        });
    });
}

// Declare a guest as deliberately unprotected -- or withdraw that.
//
// The checkboxes are the complete desired state, not a set of additions: a box
// left unticked has its PVE tag removed, so withdrawing works through the same
// dialog that granted it. The reason is what a review six months from now
// actually needs; the tag alone cannot carry it.
function _openExceptionDialog(g) {
    const exc = g.exception || {};
    const label = `${g.vmid || "?"} ${g.guest_name ? "— " + g.guest_name : ""}`;
    const body = h("div");
    body.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" },
        t("inv_exc_intro")));

    const cbBackup = h("input", { type: "checkbox", id: "exc-backup" });
    const cbRepl = h("input", { type: "checkbox", id: "exc-repl" });
    if (exc.no_backup) cbBackup.setAttribute("checked", "checked");
    if (exc.no_replication) cbRepl.setAttribute("checked", "checked");
    const row = (cb, text) => h("label", {
        style: "display:flex;align-items:center;gap:8px;cursor:pointer;margin-bottom:6px",
    }, [cb, h("span", {}, text)]);
    body.appendChild(row(cbBackup, t("inv_exc_no_backup")));
    body.appendChild(row(cbRepl, t("inv_exc_no_replication")));

    body.appendChild(h("label", { style: "display:block;font-size:12px;margin-top:10px" },
        t("inv_exc_reason")));
    const reason = h("input", { className: "form-control", id: "exc-reason",
                                style: "margin-top:4px" });
    reason.value = exc.reason || "";
    body.appendChild(reason);

    // The confirm button lives in the modal footer, where openModal wires the
    // listener itself -- the body goes in as HTML, so a handler attached to a
    // button built here would be dropped on the way in.
    const save = async () => {
        const kinds = [];
        if (document.getElementById("exc-backup").checked) kinds.push("backup");
        if (document.getElementById("exc-repl").checked) kinds.push("replication");
        try {
            const r = await API.post(
                "/api/pve/guest-exceptions?host=" + encodeURIComponent(currentHost),
                { vmid: String(g.vmid), kinds,
                  reason: document.getElementById("exc-reason").value });
            if (!r.success) throw new Error(r.error || t("failed"));
            toast(kinds.length ? t("inv_exc_saved") : t("inv_exc_withdrawn"), "success");
            closeModal();
            viewInventory();
        } catch (e) {
            toast(e.message || t("failed"), "error");
        }
    };
    openModal(t("inv_exc_title") + ": " + label, body.outerHTML, save);
}

async function viewInventory() {
    const header = () => h("div", { className: "page-header" }, [
        h("h2", {}, t("inv_title")),
        h("p", {}, t("inv_subtitle")),
    ]);

    if (!currentHost) {
        const c = h("div");
        c.appendChild(header());
        c.appendChild(h("div", { className: "card" },
            h("div", { className: "card-body" }, t("select_host_first"))));
        setContent(c); return;
    }

    // Progress card while the task runs -- a blank page for two minutes reads
    // as a hang, which is how this looked before the timeout was diagnosed.
    const waiting = h("div");
    waiting.appendChild(header());
    const progress = h("span", {}, t("inv_collecting"));
    waiting.appendChild(h("div", { className: "card" },
        h("div", { className: "card-body" }, progress)));
    setContent(waiting);

    let m;
    try {
        // Scoped to the selected host AS SOURCE: with hosts replicating to each
        // other, an unscoped view lists every guest twice, once per direction.
        m = await _collectInventory(currentHost, (p) => {
            progress.textContent = p ? t("inv_collecting_at", p) : t("inv_collecting");
        });
    } catch (e) {
        const c = h("div");
        c.appendChild(header());
        c.appendChild(h("div", { className: "card" },
            h("div", { className: "card-body" }, e.message || t("failed"))));
        setContent(c); return;
    }

    const container = h("div");
    container.appendChild(header());

    // Every guest of the selected host, replicated ones first, then the ones
    // without a copy. The page used to be blank for a host that replicated
    // nothing at all -- which is exactly the host whose guests live on backups
    // alone, and the one whose protection is most worth showing.
    const guests = m.guests || [];
    const noCopy = m.without_copy_count || 0;
    const mismatch = guests.filter(g => g.config_mismatch).length;

    // Summary tiles. One row -- backup sits right next to "no copy", the
    // replication-gap tile it mirrors, so the two kinds of missing protection
    // read together instead of backup trailing off on its own. Column count
    // matches the actual tile count: with backup data absent that's 4, and a
    // 5-column grid would leave a visible gap at the end of the row.
    const tile = (label, value, ok) => {
        const c = h("div", { className: "stat-card" });
        c.appendChild(h("div", { className: "stat-label" }, label));
        c.appendChild(h("div", {
            className: "stat-value",
            style: ok === false ? "color:var(--error,#f44336)" : (ok === true ? "color:var(--success,#4caf50)" : ""),
        }, String(value)));
        return c;
    };
    // Total guests, not replicated ones: on a host that backs up everything and
    // replicates nothing, a leading "0" would misread as "nothing here".
    const tileDefs = [
        [t("inv_guests"), guests.length],
        // Deliberately uncoloured: "not replicated" is a fact, not a verdict.
        // Whether it matters depends on the backup, which the next tile judges
        // -- colouring this one red would contradict the Zustand column, which
        // calls a backed-up-but-unreplicated guest OK.
        [t("inv_no_copy"), noCopy],
    ];
    if (m.backup_states_present) {
        const noBackup = m.backup_at_risk_count || 0;
        tileDefs.push([t("inv_no_backup"), noBackup, noBackup === 0]);
    }
    tileDefs.push([t("inv_mismatch"), mismatch, mismatch === 0]);
    tileDefs.push([t("inv_snapshots"), m.snapshot_count || 0]);
    const tiles = h("div", { className: `grid grid-${tileDefs.length}`, style: "gap:12px;margin-bottom:16px" });
    for (const [label, value, ok] of tileDefs) tiles.appendChild(tile(label, value, ok));
    container.appendChild(tiles);

    // AI report
    const repCard = h("div", { className: "card", style: "margin-bottom:16px" });
    repCard.appendChild(h("div", { className: "card-header" }, t("inv_report_title")));
    const repBody = h("div", { className: "card-body" });
    repBody.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" }, t("inv_report_intro")));
    const repBtn = h("button", { className: "btn btn-primary btn-sm" }, t("inv_report_btn"));
    const repStatus = h("div", { style: "font-size:12px;margin-top:8px" });
    repBtn.onclick = async () => {
        repBtn.disabled = true; repStatus.textContent = t("mig_starting");
        try {
            const r = await API.post("/api/ai/replication-report", { host: currentHost });
            pollReplicationTask(r.task_id, {
                onTick: rec => { repStatus.textContent = rec.progress || t("mig_running"); },
                onDone: rec => {
                    repBtn.disabled = false;
                    const ok = rec.result && rec.result.success;
                    repStatus.textContent = (ok ? "✓ " : "✗ ") +
                        (ok ? t("inv_report_done") : ((rec.result || {}).error || t("failed")));
                    if (ok) toast(t("inv_report_done"), "success");
                },
                onError: msg => { repBtn.disabled = false; repStatus.textContent = "✗ " + msg; },
            });
        } catch (e) { repBtn.disabled = false; repStatus.textContent = "✗ " + (e.message || ""); }
    };
    repBody.appendChild(repBtn);
    repBody.appendChild(repStatus);
    repCard.appendChild(repBody);
    container.appendChild(repCard);

    // Matrix
    const card = h("div", { className: "card" });
    card.appendChild(h("div", { className: "card-header" }, t("inv_matrix")));
    const invBkNote = _backupUnreadableNote({
        unreadable: m.backup_unreadable, readable: m.backup_readable,
        tasklog: m.backup_tasklog,
        error: m.backup_error,
    });
    if (invBkNote) card.appendChild(invBkNote);
    // The run of a pull setup (Miyagi), when this source has one.
    const invCycle = _cycleCard(m.cycle, { link: true });
    if (invCycle) container.appendChild(invCycle);
    if (!guests.length) {
        card.appendChild(h("div", { className: "empty-state" },
            t("inv_empty").replace("{h}", currentHost)));
        container.appendChild(card);
        setContent(container); return;
    }
    const table = h("table");
    table.appendChild(h("thead", {}, h("tr", {}, [
        h("th", {}, t("inv_guest")), h("th", {}, t("inv_source")),
        h("th", {}, t("inv_copies")), h("th", {}, t("backup_col")),
        h("th", {}, t("inv_state")), h("th", {}, t("actions")),
    ])));
    const tbody = h("tbody");
    for (const g of guests) {
        const tr = h("tr");
        const label = `${g.vmid || "?"} ${g.guest_name ? "— " + g.guest_name : ""}` +
            ` (${g.guest_type === "lxc" ? "CT" : "VM"})`;
        tr.appendChild(h("td", {}, h("strong", {}, label)));
        tr.appendChild(h("td", { style: "font-size:12px" }, [
            h("div", {}, g.source_host),
            g.no_snapshots
                ? h("div", { style: "color:var(--error,#f44336);font-size:11px" }, t("inv_no_snapshots"))
                : h("div", { className: "muted", style: "font-family:monospace;font-size:11px" }, g.source_dataset),
        ]));

        const copyTd = h("td", { style: "font-size:12px" });
        g.copies.filter(c => !c.is_source).forEach(c => {
            const lag = c.lag_seconds == null ? "?" : _formatAge(c.lag_seconds);
            const bad = c.missing_from_source > 0;
            // Labels the copy never receives are the replication filter at
            // work, not a gap -- naming them stops "4 missing" from looking
            // like a fault on a perfectly healthy copy.
            const excl = (c.excluded_labels || []).length
                ? ` · ${t("inv_not_replicated")}: ${c.excluded_labels.join(", ")}` : "";
            // Pill on its own line with the detail underneath, laid out like
            // the Backup column beside it -- the two read as one pattern
            // instead of one badge floating in a sentence and one above it.
            const row = h("div", { style: "margin-bottom:6px" });
            row.appendChild(_replicaBadge(c));
            row.appendChild(h("div", { style: "margin-top:2px" }, [
                h("span", {}, c.host + " "),
                h("span", { className: "muted", style: "font-size:11px" },
                    `${c.snapshot_count} ${t("inv_snaps_short")} · ${t("inv_behind")} ${lag}` +
                    (bad ? ` · ${c.missing_from_source} ${t("inv_missing")}` : "") + excl),
            ]));
            // A replica that is still snapshotted locally accumulates snapshots
            // the source's retention never prunes. Only shown where
            // zfs-auto-snapshot is actually scheduled on that host.
            if (c.local_autosnap) {
                row.appendChild(h("div", {
                    style: "color:var(--warning,#d29922);font-size:11px;margin-top:2px",
                    title: t("inv_repl_autosnap_hint"),
                }, "⚠ " + t("inv_repl_autosnap")));
            }
            copyTd.appendChild(row);
        });
        if (g.copy_count === 0) {
            copyTd.appendChild(h("span", { className: "badge badge-danger",
                                           style: "font-weight:700" }, "✗"));
            copyTd.appendChild(h("div", { style: "color:var(--error,#f44336);margin-top:2px" },
                g.no_snapshots ? t("inv_none_at_all") : t("inv_none")));
        }
        tr.appendChild(copyTd);

        // Backup: the other half of the protection picture. A guest with three
        // copies and no backup survives a dead disk but not ransomware, and
        // that is invisible until the two sit side by side.
        const bkTd = h("td", { style: "font-size:12px" });
        if (g.backup) {
            bkTd.appendChild(_backupBadge(g.backup));
            const detail = g.backup.age_seconds != null
                ? t("bk_age", _formatAge(g.backup.age_seconds))
                : t("bk_reason_" + (g.backup.reason || "unknown"));
            bkTd.appendChild(h("div", { className: "muted", style: "font-size:11px;margin-top:2px" },
                detail + ((g.backup.storages || []).length
                    ? " · " + g.backup.storages.join(", ") : "")));
        } else {
            bkTd.appendChild(h("span", { className: "muted", title: t("bk_state_unknown") }, "–"));
        }
        tr.appendChild(bkTd);

        // Overall state comes from the backend (backups.protection_state): two
        // independent defences, with a declared exception excusing only the gap
        // it names. The rule used to live here as well as in Python and the two
        // copies drifted; now this only renders the verdict.
        const hasCopy = g.copy_count > 0;
        const bkKnown = !!g.backup && g.backup.state !== "unknown";
        const bkMissing = bkKnown && g.backup.state === "red";
        const prot = g.protection || (hasCopy ? "ok" : "crit");

        const stTd = h("td", { style: "font-size:12px" });
        if (g.config_mismatch) {
            stTd.appendChild(h("span", { className: "badge badge-warning", title: g.config_mismatch }, "⚠"));
            stTd.appendChild(h("div", { className: "muted", style: "font-size:11px" }, t("inv_mismatch_hint")));
        } else if (prot === "accepted") {
            // Deliberately unprotected. Grey, not green -- an unprotected guest
            // is not a protected one, even when that is fine.
            const exc = g.exception || {};
            stTd.appendChild(h("span", {
                className: "badge badge-stopped",
                title: exc.reason || t("inv_exc_undocumented"),
            }, t("inv_exc_accepted")));
            stTd.appendChild(h("div", { className: "muted", style: "font-size:11px" },
                exc.reason || t("inv_exc_undocumented")));
        } else if (prot === "crit") {
            stTd.appendChild(h("span", { className: "badge badge-danger" }, t("inv_at_risk")));
        } else if (hasCopy && bkMissing) {
            // Replicated, but the backup read came back "no backup" -- only
            // one of the two protections is in place.
            stTd.appendChild(h("span", { className: "badge badge-warning" }, t("inv_no_backup_warn")));
            stTd.appendChild(h("div", { className: "muted", style: "font-size:11px" }, t("inv_no_backup_hint")));
        } else {
            stTd.appendChild(h("span", { className: "badge badge-online" }, t("inv_ok")));
        }
        // A declaration reality has outgrown: "needs no backup" on a guest that
        // has been getting backups for months. The note is now a lie waiting to
        // mislead whoever reads it next.
        if (g.stale_exception) {
            stTd.appendChild(h("div", {
                style: "color:var(--warning,#d29922);font-size:11px;margin-top:2px",
            }, t("inv_exc_stale")));
        }
        tr.appendChild(stTd);

        const actTd = h("td");
        actTd.appendChild(h("button", {
            className: "btn btn-sm",
            onClick: () => _openExceptionDialog(g),
        }, t("inv_exc_btn")));
        tr.appendChild(actTd);
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    card.appendChild(table);
    container.appendChild(card);
    setContent(container);
}

// Near-live guest migration between two non-clustered hosts. Four numbered
// steps mirroring the PVE Config Restore layout: check -> pre-copy -> cutover
// -> finish/rollback. The pre-copy runs while the guest is up; only the cutover
// has downtime.
async function viewMigrate() {
    setContent(loading());
    let hosts;
    try { hosts = await API.get("/api/hosts"); }
    catch (e) { setContent(h("p", { className: "muted" }, e.message || "")); return; }

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("mig_title")),
        h("p", {}, t("mig_subtitle")),
    ]));
    if (hosts.length < 2) {
        container.appendChild(h("div", { className: "card" },
            h("div", { className: "card-body" }, t("mig_need_two_hosts"))));
        setContent(container); return;
    }

    const opts = () => hosts.map(hh => h("option", { value: hh.address },
        (hh.name || hh.address) + " (" + hh.address + ")"));
    const lbl = txt => h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, txt);

    const srcSel = h("select", { className: "form-input" }, opts());
    const guestSel = h("select", { className: "form-input" }, h("option", { value: "" }, t("loading")));
    const tgtSel = h("select", { className: "form-input" }, opts());
    if (tgtSel.options.length > 1) tgtSel.selectedIndex = 1;
    const rootSel = h("select", { className: "form-input" }, h("option", { value: "" }, t("loading")));
    const storSel = h("select", { className: "form-input" }, h("option", { value: "" }, t("loading")));
    const newVmidInp = h("input", { type: "text", className: "form-input", placeholder: t("mig_same_vmid"), style: "max-width:140px" });

    let pf = null;                 // last preflight result (plan + direction)
    const checksBox = h("div", { style: "margin-top:12px" });

    const _guest = () => {
        const o = guestSel.options[guestSel.selectedIndex];
        return o && o.value ? JSON.parse(o.value) : null;
    };
    const _base = () => {
        const g = _guest();
        return {
            source: srcSel.value, target: tgtSel.value,
            vmid: g ? g.vmid : "", gtype: g ? g.type : "qemu",
            target_root: rootSel.value,
            target_storage: storSel.value,
            new_vmid: newVmidInp.value.trim() || null,
        };
    };
    // Every step after the preflight names the plan the server keeps; the
    // plan itself (what moves where, what gets destroyed) never travels back.
    const _planRef = () => ({ source: srcSel.value, target: tgtSel.value,
                              plan_id: pf ? pf.plan_id : "" });
    const _planGone = (r) => {
        if (!r || !r.plan_expired) return false;
        pf = null;
        toast(t("mig_plan_expired"), "error");
        return true;
    };

    async function loadGuests() {
        guestSel.innerHTML = "";
        guestSel.appendChild(h("option", { value: "" }, t("loading")));
        try {
            const r = await API.get("/api/migrate/guests?host=" + encodeURIComponent(srcSel.value));
            guestSel.innerHTML = "";
            const gs = r.guests || [];
            if (!gs.length) { guestSel.appendChild(h("option", { value: "" }, t("mig_no_guests"))); return; }
            gs.forEach(g => guestSel.appendChild(h("option", { value: JSON.stringify(g) },
                `${g.vmid} — ${g.name || "?"} (${g.type === "lxc" ? "CT" : "VM"}, ${g.status})`)));
        } catch (e) { guestSel.innerHTML = ""; guestSel.appendChild(h("option", { value: "" }, e.message || t("failed"))); }
    }
    // Target datasets: only filesystems that can actually hold guest disks
    // (see candidate_target_roots) -- <pool>/data comes first, so the common
    // case is preselected and the field can't be mistyped.
    async function loadTargetDatasets() {
        rootSel.innerHTML = "";
        rootSel.appendChild(h("option", { value: "" }, t("loading")));
        try {
            const r = await API.get("/api/migrate/target-datasets?host=" + encodeURIComponent(tgtSel.value));
            rootSel.innerHTML = "";
            const ds = r.datasets || [];
            if (!ds.length) { rootSel.appendChild(h("option", { value: "" }, t("mig_no_datasets"))); return; }
            ds.forEach(d => rootSel.appendChild(h("option", { value: d.name },
                d.name + (d.avail ? "  (" + d.avail + " " + t("mig_free") + ")" : ""))));
        } catch (e) {
            rootSel.innerHTML = "";
            rootSel.appendChild(h("option", { value: "" }, e.message || t("failed")));
        }
    }
    // Target storage: the disks land in the chosen dataset, but the guest config
    // keeps pointing at a storage ID -- if they disagree PVE can't find the
    // disks and the guest fails to start long after the migration "succeeded".
    // Preselecting the storage whose pool IS the chosen dataset makes the
    // cross-datastore case correct by default.
    let _storages = [];
    function syncStorageSel() {
        // The storage follows from the dataset, so only offer the ones that
        // actually write into it: exactly one -> show it read-only, several
        // (same pool, different content/node restrictions) -> let the user
        // choose, none -> empty, and the preflight offers to create one.
        const matches = _storages.filter(s => s.pool === rootSel.value);
        storSel.innerHTML = "";
        if (!matches.length) {
            storSel.appendChild(h("option", { value: "" }, t("mig_no_storages")));
            storSel.disabled = true;
            return;
        }
        matches.forEach(s => storSel.appendChild(h("option", { value: s.storage },
            s.storage + "  (" + s.pool + ")")));
        storSel.value = matches[0].storage;
        storSel.disabled = matches.length === 1;
    }
    async function loadTargetStorages() {
        storSel.innerHTML = "";
        storSel.appendChild(h("option", { value: "" }, t("loading")));
        try {
            const r = await API.get("/api/migrate/target-storages?host=" + encodeURIComponent(tgtSel.value));
            _storages = r.storages || [];
        } catch (e) { _storages = []; }
        syncStorageSel();
    }
    srcSel.onchange = loadGuests;
    tgtSel.onchange = async () => { await loadTargetDatasets(); await loadTargetStorages(); };
    rootSel.onchange = syncStorageSel;
    // A plan belongs to the selection it was made for. Change any input and
    // it is dropped -- otherwise a rollback confirmed for guest 101 would act
    // on the guest 100 that was checked earlier (the server only knows the
    // plan id).
    const _dropPlan = () => {
        if (!pf) return;
        pf = null;
        checksBox.innerHTML = "";
        checksBox.appendChild(h("p", { className: "muted" }, t("mig_plan_stale")));
        buildMaps();
    };
    [srcSel, tgtSel, guestSel, rootSel, storSel].forEach(el => el.addEventListener("change", _dropPlan));
    newVmidInp.addEventListener("input", _dropPlan);
    await loadGuests();
    await loadTargetDatasets();
    await loadTargetStorages();

    // --- 1. selection + preflight -----------------------------------------
    const card1 = h("div", { className: "card" });
    card1.appendChild(h("div", { className: "card-header" }, t("mig_step1")));
    const b1 = h("div", { className: "card-body" });
    b1.appendChild(h("div", { style: "display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px" }, [
        h("div", {}, [lbl(t("mig_source")), srcSel]),
        h("div", {}, [lbl(t("mig_guest")), guestSel]),
        h("div", {}, [lbl(t("mig_target")), tgtSel]),
        h("div", {}, [lbl(t("mig_target_root")), rootSel]),
        h("div", {}, [lbl(t("mig_target_storage")), storSel]),
        h("div", {}, [lbl(t("mig_new_vmid")), newVmidInp]),
    ]));
    const checkBtn = h("button", { className: "btn btn-primary btn-sm", style: "margin-top:12px" }, t("mig_check"));
    checkBtn.onclick = async () => {
        const g = _guest();
        if (!g) { toast(t("mig_no_guest_selected"), "error"); return; }
        if (!rootSel.value) { toast(t("mig_need_root"), "error"); return; }
        checkBtn.disabled = true;
        checksBox.innerHTML = "";
        checksBox.appendChild(h("p", { className: "muted" }, t("mig_checking")));
        try {
            pf = await API.post("/api/migrate/preflight", _base());
        } catch (e) { checksBox.innerHTML = ""; checksBox.appendChild(h("p", { style: "color:var(--danger)" }, e.message || t("failed"))); checkBtn.disabled = false; return; }
        checkBtn.disabled = false;
        checksBox.innerHTML = "";
        if (!pf.success && pf.error) {
            checksBox.appendChild(h("p", { style: "color:var(--danger)" }, pf.error));
            return;
        }
        (pf.checks || []).forEach(c => {
            const color = c.level === "ok" ? "var(--success)" : (c.level === "warn" ? "var(--warning)" : "var(--danger)");
            const mark = c.level === "ok" ? "✓" : (c.level === "warn" ? "⚠" : "✗");
            const row = h("div", { style: "display:flex;gap:8px;font-size:12px;margin-bottom:4px;align-items:center;flex-wrap:wrap" }, [
                h("span", { style: "color:" + color + ";font-weight:700" }, mark),
                h("span", { style: "min-width:120px;font-family:monospace" }, t("mig_chk_" + c.id)),
                h("span", { className: "muted" }, c.detail || ""),
            ]);
            // Missing host-to-host SSH is the one failed check we can fix from
            // here: bootstrap the target->source trust (same mechanism the
            // replication setup uses), then re-run the preflight.
            if (c.id === "ssh" && !c.ok) {
                const fixBtn = h("button", { className: "btn btn-sm" }, t("mig_setup_ssh"));
                fixBtn.onclick = async () => {
                    if (!confirm(t("mig_setup_ssh_confirm").replace("{t}", tgtSel.value).replace("{s}", srcSel.value))) return;
                    fixBtn.disabled = true; fixBtn.textContent = t("mig_setup_ssh_running");
                    try {
                        const r = await API.post("/api/migrate/setup-ssh", _base());
                        if (r.success) { toast(t("mig_setup_ssh_ok"), "success"); checkBtn.onclick(); }
                        else {
                            fixBtn.disabled = false; fixBtn.textContent = t("mig_setup_ssh");
                            openModal(t("mig_setup_ssh_failed"),
                                `<pre class="output" style="font-size:11px">${escapeHtml(r.error || JSON.stringify(r, null, 2))}</pre>`);
                        }
                    } catch (e) {
                        fixBtn.disabled = false; fixBtn.textContent = t("mig_setup_ssh");
                        toast(e.message || t("failed"), "error");
                    }
                };
                row.appendChild(fixBtn);
            }
            // No storage on the target writes into the chosen dataset -- offer to
            // register it. Only when nothing matches: if a matching storage
            // exists the fix is to pick it, not to create another one.
            if (c.id === "storage" && !c.ok && !((pf.storage_suggestions || []).length)) {
                const idInp = h("input", {
                    type: "text", className: "form-input",
                    value: pf.storage_id_suggestion || "",
                    style: "max-width:150px;height:26px;font-size:12px",
                });
                const mkBtn = h("button", { className: "btn btn-sm" }, t("mig_create_storage"));
                mkBtn.onclick = async () => {
                    const sid = idInp.value.trim();
                    if (!sid) { toast(t("mig_create_storage_need_id"), "error"); return; }
                    if (!confirm(t("mig_create_storage_confirm")
                        .replace("{i}", sid).replace("{d}", rootSel.value).replace("{h}", tgtSel.value))) return;
                    mkBtn.disabled = true; mkBtn.textContent = t("mig_create_storage_running");
                    try {
                        const r = await API.post("/api/migrate/create-storage", {
                            target: tgtSel.value, storage_id: sid, dataset: rootSel.value,
                        });
                        if (r.success) {
                            toast(t("mig_create_storage_ok").replace("{i}", sid), "success");
                            await loadTargetStorages();
                            checkBtn.onclick();
                        } else {
                            mkBtn.disabled = false; mkBtn.textContent = t("mig_create_storage");
                            openModal(t("mig_create_storage_failed"),
                                `<pre class="output" style="font-size:11px">${escapeHtml(r.output || r.error || "")}</pre>`);
                        }
                    } catch (e) {
                        mkBtn.disabled = false; mkBtn.textContent = t("mig_create_storage");
                        toast(e.message || t("failed"), "error");
                    }
                };
                row.appendChild(idInp);
                row.appendChild(mkBtn);
            }
            checksBox.appendChild(row);
        });
        if ((pf.plan || []).length) {
            const rows = pf.plan.map(p =>
                `<tr><td style="font-family:monospace">${escapeHtml(p.source_dataset)}</td>` +
                `<td style="font-family:monospace">${escapeHtml(p.target_dataset)}</td>` +
                `<td>${escapeHtml(p.used || "")}</td>` +
                `<td>${p.mode === "incremental" ? "⏩ " + escapeHtml(t("mig_incremental")) + " (" + escapeHtml(p.common_snapshot) + ")" : escapeHtml(t("mig_full"))}</td></tr>`).join("");
            const tbl = h("div", { style: "overflow-x:auto;margin-top:10px" });
            tbl.innerHTML = `<table class="data-table" style="width:100%;font-size:12px"><thead><tr>` +
                `<th>${escapeHtml(t("mig_src_ds"))}</th><th>${escapeHtml(t("mig_tgt_ds"))}</th>` +
                `<th>${escapeHtml(t("mig_size"))}</th><th>${escapeHtml(t("mig_mode"))}</th></tr></thead><tbody>${rows}</tbody></table>`;
            checksBox.appendChild(tbl);
        }
        buildMaps();
    };
    b1.appendChild(checkBtn);
    b1.appendChild(checksBox);
    card1.appendChild(b1);
    container.appendChild(card1);

    // --- 2. pre-copy -------------------------------------------------------
    const card2 = h("div", { className: "card", style: "margin-top:16px" });
    card2.appendChild(h("div", { className: "card-header" }, t("mig_step2")));
    const b2 = h("div", { className: "card-body" });
    b2.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" }, t("mig_precopy_intro")));
    const preBtn = h("button", { className: "btn btn-primary btn-sm" }, t("mig_precopy_start"));
    const preStatus = h("div", { style: "font-size:12px;margin-top:8px" });
    preBtn.onclick = async () => {
        if (!pf || !pf.can_precopy) { toast(t("mig_run_check_first"), "error"); return; }
        preBtn.disabled = true; preStatus.textContent = t("mig_starting");
        try {
            const r = await API.post("/api/migrate/precopy", _planRef());
            if (_planGone(r)) { preBtn.disabled = false; preStatus.textContent = ""; return; }
            if (!r.task_id) throw new Error(r.error || t("failed"));
            pollReplicationTask(r.task_id, {
                onTick: rec => { preStatus.textContent = rec.progress || t("mig_running"); },
                onDone: rec => {
                    preBtn.disabled = false;
                    const ok = rec.result && rec.result.success;
                    preStatus.textContent = (ok ? "✓ " : "✗ ") + (rec.progress || "");
                    toast(ok ? t("mig_precopy_ok") : t("mig_precopy_failed"), ok ? "success" : "error");
                    if (ok) checkBtn.onclick();     // refresh: next run is incremental
                },
                onError: msg => { preBtn.disabled = false; preStatus.textContent = "✗ " + msg; toast(msg, "error"); },
            });
        } catch (e) { preBtn.disabled = false; preStatus.textContent = ""; toast(e.message || t("failed"), "error"); }
    };
    b2.appendChild(preBtn);
    b2.appendChild(preStatus);
    card2.appendChild(b2);
    container.appendChild(card2);

    // --- 3. cutover --------------------------------------------------------
    const card3 = h("div", { className: "card", style: "margin-top:16px" });
    card3.appendChild(h("div", { className: "card-header" }, t("mig_step3")));
    const b3 = h("div", { className: "card-body" });
    b3.appendChild(h("div", {
        style: "color:var(--warning);background:rgba(210,153,34,0.08);border:1px solid var(--warning);border-radius:6px;padding:8px;font-size:12px;margin-bottom:10px",
    }, t("mig_cutover_warn")));
    const mapsBox = h("div", { style: "display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:10px" });
    const storeInfo = h("div", { style: "font-size:12px;margin-bottom:10px" });
    const bridgeInputs = {};
    function buildMaps() {
        // The storage rewrite is derived, not typed: the source IDs come from
        // the guest config, the destination is the storage picked in step 1.
        storeInfo.innerHTML = "";
        const from = (pf && pf.source_storages) || [];
        const to = (pf && pf.target_storage) || "";
        if (from.length && to) {
            from.forEach(f => storeInfo.appendChild(h("div", { className: "muted" },
                f === to ? `${t("mig_storage_keep")}: ${f}` : `${t("mig_storage_rewrite")}: ${f} → ${to}`)));
        }
        mapsBox.innerHTML = "";
        Object.keys(bridgeInputs).forEach(k => delete bridgeInputs[k]);
        // One picker per bridge the guest uses, filled with the bridges that
        // actually exist on the target (the preflight already looked them up).
        // Same-named bridge is preselected, so the common case needs no action.
        const tgtBr = (pf && pf.target_bridges) || [];
        ((pf && pf.bridges) || []).forEach(br => {
            const sel = h("select", { className: "form-input" },
                (tgtBr.length ? tgtBr : [br]).map(b => h("option", { value: b }, b)));
            if (tgtBr.includes(br)) sel.value = br;
            bridgeInputs[br] = sel;
            mapsBox.appendChild(h("div", {}, [lbl(t("mig_bridge_map").replace("{b}", br)), sel]));
        });
    }
    buildMaps();
    const startCb = h("input", { type: "checkbox", checked: true });
    const cutBtn = h("button", { className: "btn btn-warning btn-sm" }, t("mig_cutover_start"));
    const cutStatus = h("div", { style: "font-size:12px;margin-top:8px" });
    cutBtn.onclick = async () => {
        if (!pf || !pf.can_cutover) { toast(t("mig_run_check_first"), "error"); return; }
        if (!confirm(t("mig_cutover_confirm").replace("{g}", pf.vmid || "?").replace("{h}", tgtSel.value))) return;
        // The storage rewrite is derived on the server from the storage the
        // preflight checked; only the bridge choices are sent.
        const bmap = {};
        Object.entries(bridgeInputs).forEach(([from, inp]) => {
            if (inp.value.trim() && inp.value.trim() !== from) bmap[from] = inp.value.trim();
        });
        cutBtn.disabled = true; cutStatus.textContent = t("mig_starting");
        try {
            const r = await API.post("/api/migrate/cutover", Object.assign(_planRef(), {
                bridge_map: bmap, start_on_target: startCb.checked,
            }));
            if (_planGone(r)) { cutBtn.disabled = false; cutStatus.textContent = ""; return; }
            if (!r.task_id) throw new Error(r.error || t("failed"));
            pollReplicationTask(r.task_id, {
                onTick: rec => { cutStatus.textContent = rec.progress || t("mig_running"); },
                onDone: rec => {
                    cutBtn.disabled = false;
                    const res = rec.result || {};
                    cutStatus.textContent = (res.success ? "✓ " : "✗ ") + (rec.progress || "");
                    toast(res.success ? t("mig_cutover_ok") : (res.error || t("mig_cutover_failed")),
                        res.success ? "success" : "error");
                },
                onError: msg => { cutBtn.disabled = false; cutStatus.textContent = "✗ " + msg; toast(msg, "error"); },
            });
        } catch (e) { cutBtn.disabled = false; cutStatus.textContent = ""; toast(e.message || t("failed"), "error"); }
    };
    b3.appendChild(storeInfo);
    b3.appendChild(mapsBox);
    b3.appendChild(h("label", { style: "display:flex;align-items:center;gap:6px;font-size:12px;margin-bottom:10px" },
        [startCb, h("span", {}, t("mig_start_on_target"))]));
    b3.appendChild(cutBtn);
    b3.appendChild(cutStatus);
    card3.appendChild(b3);
    container.appendChild(card3);

    // --- 4. finish / rollback ---------------------------------------------
    const card4 = h("div", { className: "card", style: "margin-top:16px" });
    card4.appendChild(h("div", { className: "card-header" }, t("mig_step4")));
    const b4 = h("div", { className: "card-body" });
    b4.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" }, t("mig_finish_intro")));
    const rbBtn = h("button", { className: "btn btn-sm" }, t("mig_rollback"));
    const cleanBtn = h("button", { className: "btn btn-danger btn-sm", style: "margin-left:8px" }, t("mig_cleanup"));
    const finStatus = h("div", { style: "font-size:12px;margin-top:8px" });
    rbBtn.onclick = async () => {
        if (!pf || !pf.plan_id) { toast(t("mig_run_check_first"), "error"); return; }
        if (!confirm(t("mig_rollback_confirm").replace("{g}", pf.vmid || "?"))) return;
        rbBtn.disabled = true; finStatus.textContent = t("mig_running");
        try {
            const r = await API.post("/api/migrate/rollback", _planRef());
            if (_planGone(r)) { rbBtn.disabled = false; finStatus.textContent = ""; return; }
            finStatus.textContent = (r.success ? "✓ " : "✗ ") +
                (r.steps || []).map(s => s.step + (s.success ? " ok" : " FAIL")).join(", ");
            toast(r.success ? t("mig_rollback_ok") : t("mig_rollback_failed"), r.success ? "success" : "error");
        } catch (e) { finStatus.textContent = "✗ " + (e.message || ""); }
        finally { rbBtn.disabled = false; }
    };
    cleanBtn.onclick = async () => {
        if (!pf || !(pf.plan || []).length) { toast(t("mig_run_check_first"), "error"); return; }
        if (!confirm(t("mig_cleanup_confirm").replace("{g}", pf.vmid || "?").replace("{h}", srcSel.value))) return;
        cleanBtn.disabled = true; finStatus.textContent = t("mig_running");
        try {
            const r = await API.post("/api/migrate/cleanup-source", _planRef());
            if (_planGone(r)) { cleanBtn.disabled = false; finStatus.textContent = ""; return; }
            finStatus.textContent = (r.success ? "✓ " : "✗ ") +
                (r.results || []).map(s => s.step + (s.success ? " ok" : " FAIL")).join(", ");
            toast(r.success ? t("mig_cleanup_ok") : t("mig_cleanup_failed"), r.success ? "success" : "error");
        } catch (e) { finStatus.textContent = "✗ " + (e.message || ""); }
        finally { cleanBtn.disabled = false; }
    };
    b4.appendChild(h("div", {}, [rbBtn, cleanBtn]));
    b4.appendChild(finStatus);

    // Leftover migrate-* snapshots: needed as the incremental base during the
    // migration, pure clutter afterwards (and the snapshot check would report
    // them as forgotten "manual" snapshots).
    const snapBox = h("div", { style: "margin-top:14px;border-top:1px solid var(--border);padding-top:12px" });
    snapBox.appendChild(h("div", { style: "font-size:12px;font-weight:600;margin-bottom:4px" }, t("mig_snaps_title")));
    snapBox.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" }, t("mig_snaps_intro")));
    const keepCb = h("input", { type: "checkbox", checked: true });
    const snapList = h("div", { style: "font-size:12px;margin-top:6px" });
    const snapBtn = h("button", { className: "btn btn-sm" }, t("mig_snaps_show"));
    const snapDel = h("button", { className: "btn btn-danger btn-sm", style: "margin-left:8px;display:none" }, t("mig_snaps_delete"));
    snapBtn.onclick = async () => {
        if (!pf || !(pf.plan || []).length) { toast(t("mig_run_check_first"), "error"); return; }
        snapBtn.disabled = true; snapList.textContent = t("mig_running");
        try {
            const r = await API.post("/api/migrate/snapshots", _planRef());
            if (_planGone(r)) { snapList.textContent = ""; return; }
            snapList.innerHTML = "";
            const all = [...(r.source || []).map(s => [t("mig_side_source"), s]),
                         ...(r.target || []).map(s => [t("mig_side_target"), s])];
            if (!all.length) {
                snapList.appendChild(h("div", { style: "color:var(--success)" }, "✓ " + t("mig_snaps_none")));
                snapDel.style.display = "none";
            } else {
                all.forEach(([side, s]) => snapList.appendChild(
                    h("div", { style: "font-family:monospace" }, `${side}: ${s.full}  (${s.used})`)));
                snapDel.style.display = "";
            }
        } catch (e) { snapList.textContent = "✗ " + (e.message || ""); }
        finally { snapBtn.disabled = false; }
    };
    snapDel.onclick = async () => {
        if (!confirm(t("mig_snaps_confirm"))) return;
        snapDel.disabled = true;
        try {
            const r = await API.post("/api/migrate/cleanup-snapshots", Object.assign(_planRef(), {
                keep_latest_on_target: keepCb.checked,
            }));
            if (_planGone(r)) return;
            if (r.success) { toast(t("mig_snaps_ok").replace("{n}", String(r.deleted || 0)), "success"); snapBtn.onclick(); }
            else { openModal(t("mig_snaps_failed"), `<pre class="output" style="font-size:11px">${escapeHtml(r.error || JSON.stringify(r.results || [], null, 2))}</pre>`); }
        } catch (e) { toast(e.message || t("failed"), "error"); }
        finally { snapDel.disabled = false; }
    };
    snapBox.appendChild(h("label", { style: "display:flex;align-items:center;gap:6px;font-size:12px;margin-bottom:8px" },
        [keepCb, h("span", {}, t("mig_snaps_keep_latest"))]));
    snapBox.appendChild(h("div", {}, [snapBtn, snapDel]));
    snapBox.appendChild(snapList);
    b4.appendChild(snapBox);
    card4.appendChild(b4);
    container.appendChild(card4);

    setContent(container);
}


async function viewConfigRestore() {
    setContent(loading());
    let hosts;
    try { hosts = await API.get("/api/hosts"); }
    catch (e) { setContent(h("p", { className: "muted" }, e.message || "")); return; }

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("cr_title")),
        h("p", {}, t("cr_subtitle")),
    ]));
    if (!hosts.length) {
        container.appendChild(h("div", { className: "card" }, h("div", { className: "card-body" }, t("cr_no_hosts"))));
        setContent(container); return;
    }

    const _hostOpts = () => hosts.map(hh => h("option", { value: hh.address }, (hh.name || hh.address) + " (" + hh.address + ")"));
    const lbl = txt => h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" }, txt);
    const modeSel = h("select", { className: "form-input" }, [
        h("option", { value: "registered" }, t("cr_mode_registered")),
        h("option", { value: "adhoc" }, t("cr_mode_adhoc")),
    ]);
    const targetSel = h("select", { className: "form-input" }, _hostOpts());
    const adhocAddr = h("input", { type: "text", className: "form-input", placeholder: "192.168.1.251" });
    const adhocUser = h("input", { type: "text", className: "form-input", value: "root", style: "max-width:120px" });
    const adhocPass = h("input", { type: "password", className: "form-input", placeholder: "••••••••", autocomplete: "off" });
    const backupHostSel = h("select", { className: "form-input" }, _hostOpts());
    const backupSel = h("select", { className: "form-input" }, h("option", { value: "" }, t("loading")));
    const overwriteCb = h("input", { type: "checkbox" });

    const _crTarget = () => modeSel.value === "adhoc"
        ? { adhoc: { address: adhocAddr.value.trim(), user: adhocUser.value.trim() || "root", password: adhocPass.value, port: 22 } }
        : { target: targetSel.value };
    const _crAddr = () => modeSel.value === "adhoc" ? (adhocAddr.value.trim() || "?") : targetSel.value;

    // Bulk restores replace files by design. If "Overwrite" is off, the confirm
    // spells out that proceeding overwrites (so pre-existing stock files on a
    // fresh host aren't silently skipped). Proceeding always overwrites; the
    // per-file restore keeps the skip-unless-overwrite safety instead.
    const _confirmBulk = (actionMsg) => {
        let m = actionMsg;
        if (!overwriteCb.checked) m += "\n\n" + t("cr_bulk_overwrite_note");
        return confirm(m);
    };

    const regWrap = h("div", {}, targetSel);
    const adhocStatus = h("div", { style: "font-size:12px;margin-top:6px" });
    const testBtn = h("button", { className: "btn btn-sm", style: "margin-top:8px" }, t("cr_test"));
    testBtn.onclick = async () => {
        adhocStatus.innerHTML = ""; adhocStatus.appendChild(h("span", { className: "muted" }, t("cr_testing")));
        try {
            const r = await API.post("/api/dr/adhoc-test", _crTarget());
            adhocStatus.innerHTML = "";
            adhocStatus.appendChild(r.success
                ? h("span", { style: "color:var(--success)" }, "✓ " + (r.output || "").split("\n")[0])
                : h("span", { style: "color:var(--danger)" }, "✗ " + (r.error || t("failed"))));
        } catch (e) { adhocStatus.innerHTML = ""; adhocStatus.appendChild(h("span", { style: "color:var(--danger)" }, e.message || "")); }
    };
    const keyBtn = h("button", { className: "btn btn-sm", style: "margin-top:8px;margin-left:6px" }, t("cr_install_key"));
    keyBtn.onclick = async () => {
        if (!confirm(t("cr_install_key_confirm").replace("{h}", _crAddr()))) return;
        try {
            const r = await API.post("/api/dr/install-key", _crTarget());
            toast(r.success ? t("cr_install_key_ok") : (r.stderr || r.error || t("failed")), r.success ? "success" : "error");
        } catch (e) { toast(e.message || t("failed"), "error"); }
    };
    const adhocWrap = h("div", { style: "display:none" }, [
        h("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, [
            h("div", { style: "flex:1;min-width:130px" }, [lbl(t("cr_adhoc_addr")), adhocAddr]),
            h("div", {}, [lbl(t("cr_adhoc_user")), adhocUser]),
        ]),
        h("div", { style: "margin-top:6px" }, [lbl(t("cr_adhoc_pass")), adhocPass]),
        h("div", { className: "muted", style: "font-size:11px;margin-top:4px" }, t("cr_adhoc_hint")),
        h("div", {}, [testBtn, keyBtn]),
        adhocStatus,
    ]);
    modeSel.onchange = () => {
        const ad = modeSel.value === "adhoc";
        regWrap.style.display = ad ? "none" : "block";
        adhocWrap.style.display = ad ? "block" : "none";
    };

    const pick = h("div", { className: "card" });
    pick.appendChild(h("div", { className: "card-header" }, "1. " + t("cr_pick")));
    const pickBody = h("div", { className: "card-body" });
    pickBody.appendChild(h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:12px" }, [
        h("div", {}, [lbl(t("cr_target")), modeSel, h("div", { style: "margin-top:8px" }, [regWrap, adhocWrap]),
            h("div", { className: "muted", style: "font-size:11px;margin-top:3px" }, t("cr_target_hint"))]),
        h("div", {}, [lbl(t("cr_backup_host")), backupHostSel, h("div", { style: "margin-top:8px" }, [lbl(t("cr_backup")), backupSel])]),
    ]));
    pick.appendChild(pickBody);
    container.appendChild(pick);
    const contentMount = h("div");
    container.appendChild(contentMount);
    setContent(container);

    const previewFile = async (f) => {
        try {
            const r = await API.get("/api/dr/backup-file?backup_host=" + encodeURIComponent(backupHostSel.value) +
                "&file=" + encodeURIComponent(backupSel.value) + "&member=" + encodeURIComponent(f.member));
            openModal(f.path, `<pre class="output" style="max-height:400px;font-size:11px;white-space:pre-wrap">${escapeHtml(r.content || "")}</pre>`);
        } catch (e) { toast(e.message || t("failed"), "error"); }
    };
    const restoreFile = async (f) => {
        let msg = t("cr_restore_confirm").replace("{f}", f.path).replace("{h}", _crAddr());
        if (f.category === "network") msg += "\n\n" + t("cr_network_warn");
        if (f.path === "etc/fstab") msg += "\n\n" + t("cr_fstab_warn");
        if (!confirm(msg)) return;
        try {
            const r = await API.post("/api/dr/restore-file", Object.assign(_crTarget(), {
                backup_host: backupHostSel.value,
                file: backupSel.value, member: f.member, force: overwriteCb.checked,
            }));
            if (r.success) toast(t("cr_restored").replace("{dest}", r.dest || ""), "success");
            else if (r.exists) toast(t("cr_exists"), "error");
            else toast(r.error || t("failed"), "error");
        } catch (e) { toast(e.message || t("failed"), "error"); }
    };

    async function renderContents() {
        contentMount.innerHTML = "";
        if (!backupSel.value) return;
        contentMount.appendChild(h("div", { className: "muted", style: "margin-top:16px" }, t("loading")));
        let data;
        try {
            data = await API.get("/api/dr/backup-contents?backup_host=" + encodeURIComponent(backupHostSel.value) +
                "&file=" + encodeURIComponent(backupSel.value));
        } catch (e) { contentMount.innerHTML = ""; contentMount.appendChild(h("p", { className: "muted" }, e.message || "")); return; }
        contentMount.innerHTML = "";
        const files = data.files || [];

        const card = h("div", { className: "card", style: "margin-top:16px" });
        card.appendChild(h("div", { className: "card-header" }, "2. " + t("cr_restore")));
        const body = h("div", { className: "card-body" });
        card.appendChild(body);
        contentMount.appendChild(card);

        body.appendChild(h("label", { style: "display:flex;align-items:center;gap:8px;margin-bottom:12px;cursor:pointer" },
            [overwriteCb, h("span", { style: "font-size:13px" }, t("cr_overwrite"))]));

        // Primary recovery actions, in the recommended order:
        //   1) Reinstall packages (restores repos+keys itself, then installs)
        //   2) Restore all configs (everything except guests)
        //   3) Restore all guest configs
        const actionRow = h("div", { style: "display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:6px" });
        const pkgStatus = h("div", { style: "margin-top:8px" });

        // 1. Reinstall packages -- self-contained: the backend first restores
        //    the APT sources + signing keys from the backup, then installs.
        if (files.some(f => f.path === "cmd/dpkg-selections.txt")) {
            const pkgBtn = h("button", { className: "btn btn-warning btn-sm" }, "1. " + t("cr_pkg_install"));
            pkgBtn.onclick = async () => {
                if (!confirm(t("cr_pkg_confirm").replace("{h}", _crAddr()))) return;
                pkgBtn.disabled = true; pkgStatus.innerHTML = "";
                const prog = h("p", { className: "muted", style: "font-family:monospace;font-size:12px" }, "…");
                pkgStatus.appendChild(prog);
                let kick;
                try {
                    kick = await API.post("/api/dr/reinstall-packages", Object.assign(_crTarget(), {
                        backup_host: backupHostSel.value, file: backupSel.value,
                    }));
                } catch (e) { toast(e.message || t("failed"), "error"); pkgBtn.disabled = false; return; }
                if (!kick || !kick.task_id) { pkgStatus.innerHTML = ""; toast((kick && kick.error) || t("failed"), "error"); pkgBtn.disabled = false; return; }
                toast(t("cr_pkg_running"), "info");
                pollReplicationTask(kick.task_id, {
                    onTick: (rec) => { prog.textContent = rec.progress || "…"; },
                    onDone: (rec) => {
                        const res = rec.result || {};
                        prog.textContent = "";
                        if (res.success) {
                            toast(t("cr_pkg_ok"), "success");
                            pkgStatus.appendChild(h("p", {}, "✅ " + t("cr_pkg_ok_detail")
                                .replace("{n}", String(res.requested || 0))
                                .replace("{a}", String(res.apt_restored || 0))));
                        } else {
                            const missCount = res.missing_count || 0;
                            const missList = (res.missing || []).length
                                ? `<p style="font-family:monospace;font-size:12px;word-break:break-all">${escapeHtml((res.missing || []).join(", "))}</p>` : "";
                            const tail = res.log_tail ? `<pre class="output" style="max-height:240px;font-size:11px">${escapeHtml(res.log_tail)}</pre>` : "";
                            const repoIssue = missCount > 0 || /NO_PUBKEY|Failed to fetch|is not signed|does not have a Release file/i.test(res.log_tail || "");
                            const hint = repoIssue
                                ? `<div style="color:var(--warning);background:rgba(210,153,34,0.08);border:1px solid var(--warning);border-radius:6px;padding:8px;margin-bottom:8px">${escapeHtml(t("cr_pkg_partial_hint"))}</div>`
                                : "";
                            const summary = `<p>exit=${escapeHtml(String(res.exit_code))} · ${escapeHtml(t("cr_pkg_missing_n").replace("{n}", String(missCount)))}</p>`;
                            openModal(t("cr_pkg_failed"), `${hint}${summary}${missList}${tail}`);
                        }
                        pkgBtn.disabled = false;
                    },
                    onError: (msg) => { toast(msg || t("failed"), "error"); pkgBtn.disabled = false; },
                });
            };
            actionRow.appendChild(pkgBtn);
        }

        // 2. Restore all configs (everything restorable except guests + info)
        const cfgCount = files.filter(f => f.restorable && f.category !== "guests" && f.category !== "info").length;
        if (cfgCount) {
            const cfgBtn = h("button", { className: "btn btn-warning btn-sm" }, "2. " + t("cr_restore_all_configs").replace("{n}", String(cfgCount)));
            cfgBtn.onclick = async () => {
                const msg = t("cr_allcfg_confirm").replace("{n}", String(cfgCount)).replace("{h}", _crAddr())
                    + "\n\n" + t("cr_allcfg_warn");
                if (!_confirmBulk(msg)) return;
                cfgBtn.disabled = true;
                try {
                    const r = await API.post("/api/dr/restore-all-configs", Object.assign(_crTarget(), {
                        backup_host: backupHostSel.value, file: backupSel.value, force: true,
                    }));
                    toast(t("cr_cat_bulk_done")
                        .replace("{r}", String(r.restored || 0))
                        .replace("{s}", String(r.skipped || 0))
                        .replace("{f}", String(r.failed || 0)), r.success ? "success" : "error");
                } catch (e) { toast(e.message || t("failed"), "error"); }
                finally { cfgBtn.disabled = false; }
            };
            actionRow.appendChild(cfgBtn);
        }

        // 3. Reboot: the restored config (network, fstab, services) only takes
        //    effect after a restart. Afterwards the host is key-reachable as a
        //    REGISTERED host (authorized_keys + network came back with the
        //    configs), so switch the picker over to it and wait for it to
        //    return -- the guest configs in step 4 then go over the tool's key.
        const rebootStatus = h("div", { style: "margin-top:8px;font-size:12px" });
        const rebootBtn = h("button", { className: "btn btn-warning btn-sm" }, "3. " + t("cr_reboot"));
        rebootBtn.onclick = async () => {
            const addr = _crAddr();
            if (!confirm(t("cr_reboot_confirm").replace("{h}", addr))) return;
            rebootBtn.disabled = true;
            rebootStatus.innerHTML = "";
            try {
                const r = await API.post("/api/dr/reboot-target", _crTarget());
                if (!r || !r.success) {
                    toast((r && r.error) || t("failed"), "error");
                    rebootBtn.disabled = false; return;
                }
            } catch (e) { toast(e.message || t("failed"), "error"); rebootBtn.disabled = false; return; }
            toast(t("cr_reboot_sent"), "success");

            const reg = hosts.find(hh => hh.address === addr);
            const waitP = h("div", { className: "muted", style: "margin-top:4px" });
            if (reg) {
                // Point the picker at the registered host that was just restored
                modeSel.value = "registered";
                modeSel.onchange();
                targetSel.value = reg.address;
                rebootStatus.appendChild(h("div", { style: "color:var(--success)" },
                    "✓ " + t("cr_reboot_switched").replace("{h}", reg.name || reg.address)));
                rebootStatus.appendChild(waitP);
                let tries = 0;
                const maxTries = 30;               // ~5 min at 10 s
                const tick = async () => {
                    tries++;
                    let up = false;
                    try {
                        const tr = await API.post("/api/hosts/test", { address: reg.address });
                        up = !!(tr && tr.success);
                    } catch (e) { up = false; }
                    if (up) {
                        waitP.textContent = "✓ " + t("cr_reboot_back");
                        waitP.style.color = "var(--success)";
                        rebootBtn.disabled = false;
                        return;
                    }
                    if (tries >= maxTries) {
                        waitP.textContent = t("cr_reboot_timeout");
                        rebootBtn.disabled = false;
                        return;
                    }
                    waitP.textContent = t("cr_reboot_waiting") + " (" + tries + "/" + maxTries + ")";
                    setTimeout(tick, 10000);
                };
                waitP.textContent = t("cr_reboot_waiting");
                setTimeout(tick, 15000);           // let it actually go down first
            } else {
                rebootStatus.appendChild(h("div", { className: "muted" },
                    t("cr_reboot_no_registered").replace("{h}", addr)));
                rebootBtn.disabled = false;
            }
        };
        actionRow.appendChild(rebootBtn);

        // 4. Restore all guest configs
        const guestCount = files.filter(f => f.category === "guests").length;
        if (guestCount) {
            const bulkBtn = h("button", { className: "btn btn-warning btn-sm" }, "4. " + t("cr_restore_all_guests").replace("{n}", guestCount));
            bulkBtn.onclick = async () => {
                if (!_confirmBulk(t("cr_bulk_confirm").replace("{n}", guestCount).replace("{h}", _crAddr()))) return;
                bulkBtn.disabled = true;
                try {
                    const r = await API.post("/api/dr/restore-all-guests", Object.assign(_crTarget(), {
                        backup_host: backupHostSel.value, file: backupSel.value, force: true,
                    }));
                    toast(t("cr_bulk_done").replace("{r}", r.restored || 0).replace("{s}", r.skipped || 0), r.success ? "success" : "error");
                } catch (e) { toast(e.message || t("failed"), "error"); }
                finally { bulkBtn.disabled = false; }
            };
            actionRow.appendChild(bulkBtn);
        }

        body.appendChild(actionRow);
        body.appendChild(pkgStatus);
        body.appendChild(rebootStatus);

        _CR_CATS.forEach(cat => {
            const items = files.filter(f => f.category === cat);
            if (!items.length) return;
            const restorables = items.filter(f => f.restorable);

            // Collapsible section, collapsed by default. The caret + title
            // toggle the table; the "Restore all" button doesn't (stopPropagation).
            const caret = h("span", { style: "display:inline-block;width:12px;transition:transform .15s;color:var(--text-secondary)" }, "▶");
            const title = h("span", { className: "stat-label", style: "cursor:pointer;user-select:none" },
                [caret, " " + t("cr_cat_" + cat) + " (" + items.length + ")"]);
            const head = h("div", { style: "display:flex;align-items:center;gap:10px;margin-top:14px;margin-bottom:6px" }, [title]);

            const tbl = h("table", { className: "data-table", style: "width:100%;display:none" });
            let open = false;
            const toggle = () => {
                open = !open;
                tbl.style.display = open ? "" : "none";
                caret.style.transform = open ? "rotate(90deg)" : "";
            };
            title.onclick = toggle;

            // One-click restore for the whole category (guests keep their own
            // specialized bulk button; info has nothing restorable anyway).
            if (restorables.length && cat !== "guests") {
                const catBtn = h("button", { className: "btn btn-sm" },
                    t("cr_restore_cat").replace("{n}", String(restorables.length)));
                catBtn.onclick = async (ev) => {
                    ev.stopPropagation();
                    let msg = t("cr_cat_bulk_confirm")
                        .replace("{n}", String(restorables.length))
                        .replace("{c}", t("cr_cat_" + cat))
                        .replace("{h}", _crAddr());
                    if (cat === "network") msg += "\n\n" + t("cr_network_warn");
                    if (restorables.some(f => f.path === "etc/fstab")) msg += "\n\n" + t("cr_fstab_warn");
                    if (!_confirmBulk(msg)) return;
                    catBtn.disabled = true;
                    try {
                        const r = await API.post("/api/dr/restore-category", Object.assign(_crTarget(), {
                            backup_host: backupHostSel.value, file: backupSel.value,
                            category: cat, force: true,
                        }));
                        toast(t("cr_cat_bulk_done")
                            .replace("{r}", String(r.restored || 0))
                            .replace("{s}", String(r.skipped || 0))
                            .replace("{f}", String(r.failed || 0)),
                            r.success ? "success" : "error");
                    } catch (e) { toast(e.message || t("failed"), "error"); }
                    finally { catBtn.disabled = false; }
                };
                head.appendChild(catBtn);
            }
            body.appendChild(head);
            const tb = h("tbody");
            items.forEach(f => {
                tb.appendChild(h("tr", {}, [
                    h("td", { style: "font-family:monospace;font-size:12px;word-break:break-all" }, f.path),
                    h("td", { style: "text-align:right;color:var(--text-secondary);font-size:12px;white-space:nowrap" }, formatBytes(f.size)),
                    h("td", { style: "text-align:right;white-space:nowrap" }, [
                        h("button", { className: "btn btn-sm", onClick: () => previewFile(f) }, t("cr_view")),
                        f.restorable
                            ? h("button", { className: "btn btn-sm btn-primary", style: "margin-left:6px", onClick: () => restoreFile(f) }, t("cr_restore_one"))
                            : h("span", { className: "muted", style: "font-size:11px;margin-left:8px" }, t("cr_info_only")),
                    ]),
                ]));
            });
            tbl.appendChild(tb);
            body.appendChild(tbl);
        });

        // ZFS properties (pool-level autotrim/autoexpand + dataset props like
        // com.sun:auto-snapshot labels / quotas): not file-restorable, applied
        // via a dedicated action. zfs send -R carries dataset props for
        // replicated datasets, but NOT pool props -- this fills that gap.
        if (files.some(f => f.path === "cmd/zfs-properties.txt" || f.path === "cmd/zpool-properties.txt")) {
            const zp = h("div", { className: "card", style: "margin-top:16px" });
            zp.appendChild(h("div", { className: "card-header" }, t("cr_zfsprops_title")));
            const zpb = h("div", { className: "card-body" });
            zpb.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" }, t("cr_zfsprops_intro")));
            const prevBtn = h("button", { className: "btn btn-sm" }, t("cr_zfsprops_preview"));
            const applyBtn = h("button", { className: "btn btn-warning btn-sm", style: "margin-left:8px" }, t("cr_zfsprops_apply"));
            prevBtn.onclick = async () => {
                let r;
                try {
                    r = await API.get("/api/dr/zfs-properties?backup_host=" + encodeURIComponent(backupHostSel.value) +
                        "&file=" + encodeURIComponent(backupSel.value));
                } catch (e) { toast(e.message || t("failed"), "error"); return; }
                const rows = [];
                (r.pools || []).forEach(p => rows.push(["zpool", p.name, p.property, p.value]));
                (r.datasets || []).forEach(p => rows.push(["zfs", p.name, p.property, p.value]));
                if (!rows.length) { openModal(t("cr_zfsprops_title"), `<p>${escapeHtml(t("cr_zfsprops_none"))}</p>`); return; }
                const html = "<table class='data-table' style='width:100%;font-size:12px'><thead><tr>" +
                    `<th></th><th>${escapeHtml(t("cr_zfsprops_obj"))}</th><th>Property</th><th>${escapeHtml(t("cr_zfsprops_value"))}</th>` +
                    "</tr></thead><tbody>" +
                    rows.map(x => `<tr><td>${escapeHtml(x[0])}</td><td style='font-family:monospace'>${escapeHtml(x[1])}</td><td style='font-family:monospace'>${escapeHtml(x[2])}</td><td style='font-family:monospace'>${escapeHtml(x[3])}</td></tr>`).join("") +
                    "</tbody></table>";
                openModal(t("cr_zfsprops_title") + " (" + rows.length + ")", html);
            };
            applyBtn.onclick = async () => {
                if (!confirm(t("cr_zfsprops_confirm").replace("{h}", _crAddr()))) return;
                applyBtn.disabled = true;
                try {
                    const r = await API.post("/api/dr/apply-zfs-properties", Object.assign(_crTarget(), {
                        backup_host: backupHostSel.value, file: backupSel.value,
                    }));
                    toast(t("cr_zfsprops_done")
                        .replace("{p}", String((r.pools_set || 0) + (r.datasets_set || 0)))
                        .replace("{s}", String(r.skipped || 0))
                        .replace("{f}", String(r.failed || 0)), r.success ? "success" : "error");
                    const fails = (r.results || []).filter(x => x.status === "ERR").map(x => x.kind + " " + x.name + " : " + x.property);
                    const np = r.not_present || [];
                    let html = "";
                    if (fails.length) html += `<p><b>${escapeHtml(t("cr_zfsprops_failed_h"))}</b></p><pre class="output" style="font-size:11px">${escapeHtml(fails.join("\n"))}</pre>`;
                    if (np.length) html += `<p><b>${escapeHtml(t("cr_zfsprops_notpresent_h"))}</b></p><pre class="output" style="font-size:11px">${escapeHtml(np.join("\n"))}</pre>`;
                    if (html) openModal(t("cr_zfsprops_title"), html);
                } catch (e) { toast(e.message || t("failed"), "error"); }
                finally { applyBtn.disabled = false; }
            };
            zpb.appendChild(h("div", { style: "display:flex;align-items:center;flex-wrap:wrap" }, [prevBtn, applyBtn]));
            zp.appendChild(zpb);
            body.appendChild(zp);
        }

        // Pool import: a freshly installed host only has its new rpool -- the
        // data pools still sit on the disks un-imported, so a restored
        // storage.cfg would point at storage that does not exist yet.
        const pi = h("div", { className: "card", style: "margin-top:16px" });
        pi.appendChild(h("div", { className: "card-header" }, t("cr_poolimport_title")));
        const pib = h("div", { className: "card-body" });
        pib.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" }, t("cr_poolimport_intro")));
        const piStatus = h("div", { style: "font-size:12px" });
        const piList = h("div", { style: "margin-top:8px" });
        const piBtn = h("button", { className: "btn btn-sm" }, t("cr_poolimport_check"));
        piBtn.onclick = async () => {
            piBtn.disabled = true;
            piStatus.textContent = t("cr_poolimport_checking");
            piList.innerHTML = "";
            try {
                const r = await API.get("/api/dr/pool-import-status?" +
                    new URLSearchParams(_crTarget()).toString());
                const imported = r.imported || [], avail = r.importable || [];
                piStatus.textContent = t("cr_poolimport_imported") + ": " +
                    (imported.length ? imported.join(", ") : "—");
                if (!avail.length) {
                    piList.appendChild(h("p", { style: "color:var(--success);font-size:12px" },
                        "✓ " + t("cr_poolimport_none")));
                } else {
                    avail.forEach(p => {
                        const row = h("div", { style: "display:flex;align-items:center;gap:8px;margin-top:6px" });
                        row.appendChild(h("code", {}, p.name));
                        row.appendChild(h("span", { className: "badge badge-stopped" }, p.state || "?"));
                        const ib = h("button", { className: "btn btn-warning btn-sm" }, t("cr_poolimport_do"));
                        ib.onclick = async () => {
                            if (!confirm(t("cr_poolimport_confirm").replace("{p}", p.name).replace("{h}", _crAddr()))) return;
                            ib.disabled = true;
                            try {
                                const res = await API.post("/api/dr/import-pool", Object.assign(_crTarget(), {
                                    pool: p.name, force: true,
                                }));
                                if (res.success) { toast(t("cr_poolimport_ok").replace("{p}", p.name), "success"); piBtn.onclick(); }
                                else {
                                    ib.disabled = false;
                                    openModal(t("cr_poolimport_failed"),
                                        `<pre class="output" style="font-size:11px">${escapeHtml(res.output || res.error || "")}</pre>`);
                                }
                            } catch (e) { ib.disabled = false; toast(e.message || t("failed"), "error"); }
                        };
                        row.appendChild(ib);
                        piList.appendChild(row);
                    });
                }
            } catch (e) { piStatus.textContent = e.message || t("failed"); }
            finally { piBtn.disabled = false; }
        };
        pib.appendChild(piBtn);
        pib.appendChild(h("div", { style: "margin-top:8px" }, [piStatus, piList]));
        pi.appendChild(pib);
        body.appendChild(pi);

        // What a config restore can NOT bring back (deliberate: secrets).
        const lim = h("div", { className: "card", style: "margin-top:16px" });
        lim.appendChild(h("div", { className: "card-header" }, t("cr_limits_title")));
        const limb = h("div", { className: "card-body" });
        limb.appendChild(h("ul", { style: "font-size:12px;margin:0;padding-left:18px;color:var(--text-secondary)" },
            [t("cr_limits_pam"), t("cr_limits_hostkeys"), t("cr_limits_priv"),
             t("cr_limits_units"), t("cr_limits_cluster")].map(s => h("li", { style: "margin-bottom:4px" }, s))));
        lim.appendChild(limb);
        body.appendChild(lim);
    }

    async function loadBackups() {
        backupSel.innerHTML = ""; backupSel.appendChild(h("option", { value: "" }, t("loading")));
        try {
            const r = await API.get("/api/host-backup/list?host=" + encodeURIComponent(backupHostSel.value));
            const bs = r.backups || [];
            backupSel.innerHTML = "";
            if (!bs.length) { backupSel.appendChild(h("option", { value: "" }, t("cr_no_backups"))); contentMount.innerHTML = ""; return; }
            bs.forEach(b => backupSel.appendChild(h("option", { value: b.filename }, b.filename)));
        } catch (e) { backupSel.innerHTML = ""; backupSel.appendChild(h("option", { value: "" }, e.message || "")); return; }
        renderContents();
    }
    backupHostSel.onchange = loadBackups;
    backupSel.onchange = renderContents;
    loadBackups();
}


// -- Notifications ---------------------------------------------------------
async function viewNotifications() {
    setContent(loading());
    const config = await API.get("/api/notifications/config");

    const container = h("div");
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("notifications")),
        h("p", {}, t("notif_subtitle")),
    ]));

    // --- Telegram Card ---
    const tgCard = h("div", { className: "card" });
    tgCard.appendChild(h("div", { className: "card-header" }, [
        h("span", {}, t("telegram")),
        h("span", {
            className: `badge ${config.telegram?.enabled ? "badge-online" : "badge-offline"}`,
        }, config.telegram?.enabled ? t("enabled") : t("disabled")),
    ]));
    const tgBody = h("div", { className: "card-body" });
    tgBody.innerHTML = `
        <div class="form-group">
            <label class="checkbox-label">
                <input type="checkbox" id="tg-enabled" ${config.telegram?.enabled ? "checked" : ""}>
                ${escapeHtml(t("enable_telegram"))}
            </label>
        </div>
        <div class="form-row">
            <div class="form-group">
                <label>${escapeHtml(t("bot_token"))}</label>
                <input class="form-control" id="tg-token" placeholder="123456:ABC-DEF..." value="${escapeAttr(config.telegram?.bot_token || "")}">
            </div>
            <div class="form-group">
                <label>${escapeHtml(t("chat_id"))}</label>
                <input class="form-control" id="tg-chat-id" placeholder="-1001234567890" value="${escapeAttr(config.telegram?.chat_id || "")}">
            </div>
        </div>
        <div class="btn-group" style="margin-top:8px">
            <button class="btn btn-sm btn-success" id="tg-test-btn">${escapeHtml(t("send_test"))}</button>
        </div>
        <p style="margin-top:10px;font-size:12px;color:var(--text-secondary)">
            ${t("tg_help")}
        </p>
    `;
    tgCard.appendChild(tgBody);
    container.appendChild(tgCard);

    // --- Gotify Card ---
    const gtCard = h("div", { className: "card" });
    gtCard.appendChild(h("div", { className: "card-header" }, [
        h("span", {}, t("gotify")),
        h("span", {
            className: `badge ${config.gotify?.enabled ? "badge-online" : "badge-offline"}`,
        }, config.gotify?.enabled ? t("enabled") : t("disabled")),
    ]));
    const gtBody = h("div", { className: "card-body" });
    gtBody.innerHTML = `
        <div class="form-group">
            <label class="checkbox-label">
                <input type="checkbox" id="gt-enabled" ${config.gotify?.enabled ? "checked" : ""}>
                ${escapeHtml(t("enable_gotify"))}
            </label>
        </div>
        <div class="form-row">
            <div class="form-group">
                <label>${escapeHtml(t("server_url"))}</label>
                <input class="form-control" id="gt-url" placeholder="https://gotify.example.com" value="${escapeAttr(config.gotify?.url || "")}">
            </div>
            <div class="form-group">
                <label>${escapeHtml(t("app_token"))}</label>
                <input class="form-control" id="gt-token" placeholder="Axxxxxxxxx" value="${escapeAttr(config.gotify?.token || "")}">
            </div>
        </div>
        <div class="btn-group" style="margin-top:8px">
            <button class="btn btn-sm btn-success" id="gt-test-btn">${escapeHtml(t("send_test"))}</button>
        </div>
        <p style="margin-top:10px;font-size:12px;color:var(--text-secondary)">
            ${t("gt_help")}
        </p>
    `;
    gtCard.appendChild(gtBody);
    container.appendChild(gtCard);

    // --- Matrix Card ---
    const mxCard = h("div", { className: "card" });
    mxCard.appendChild(h("div", { className: "card-header" }, [
        h("span", {}, t("matrix")),
        h("span", {
            className: `badge ${config.matrix?.enabled ? "badge-online" : "badge-offline"}`,
        }, config.matrix?.enabled ? t("enabled") : t("disabled")),
    ]));
    const mxBody = h("div", { className: "card-body" });
    mxBody.innerHTML = `
        <div class="form-group">
            <label class="checkbox-label">
                <input type="checkbox" id="mx-enabled" ${config.matrix?.enabled ? "checked" : ""}>
                ${escapeHtml(t("enable_matrix"))}
            </label>
        </div>
        <div class="form-row">
            <div class="form-group">
                <label>${escapeHtml(t("homeserver"))}</label>
                <input class="form-control" id="mx-homeserver" placeholder="https://matrix.org" value="${escapeAttr(config.matrix?.homeserver || "")}">
            </div>
            <div class="form-group">
                <label>${escapeHtml(t("access_token_label"))}</label>
                <input class="form-control" id="mx-token" placeholder="syt_..." value="${escapeAttr(config.matrix?.access_token || "")}">
            </div>
        </div>
        <div class="form-group">
            <label>${escapeHtml(t("room_id"))}</label>
            <input class="form-control" id="mx-room" placeholder="!abc123:matrix.org" value="${escapeAttr(config.matrix?.room_id || "")}">
        </div>
        <div class="btn-group" style="margin-top:8px">
            <button class="btn btn-sm btn-success" id="mx-test-btn">${escapeHtml(t("send_test"))}</button>
        </div>
        <p style="margin-top:10px;font-size:12px;color:var(--text-secondary)">
            ${t("mx_help")}
        </p>
    `;
    mxCard.appendChild(mxBody);
    container.appendChild(mxCard);

    // --- Email Card ---
    const emCard = h("div", { className: "card" });
    emCard.appendChild(h("div", { className: "card-header" }, [
        h("span", {}, t("email")),
        h("span", {
            className: `badge ${config.email?.enabled ? "badge-online" : "badge-offline"}`,
        }, config.email?.enabled ? t("enabled") : t("disabled")),
    ]));
    const emBody = h("div", { className: "card-body" });
    const em = config.email || {};
    const sec = em.security || "starttls";
    emBody.innerHTML = `
        <div class="form-group">
            <label class="checkbox-label">
                <input type="checkbox" id="em-enabled" ${em.enabled ? "checked" : ""}>
                ${escapeHtml(t("enable_email"))}
            </label>
        </div>
        <div class="form-row">
            <div class="form-group">
                <label>${escapeHtml(t("email_smtp_host"))}</label>
                <input class="form-control" id="em-host" placeholder="smtp.example.com" value="${escapeAttr(em.smtp_host || "")}">
            </div>
            <div class="form-group" style="max-width:140px">
                <label>${escapeHtml(t("email_smtp_port"))}</label>
                <input class="form-control" id="em-port" type="number" min="1" max="65535" value="${em.smtp_port || 587}">
            </div>
            <div class="form-group">
                <label>${escapeHtml(t("email_security"))}</label>
                <select class="form-control" id="em-security">
                    <option value="starttls" ${sec === "starttls" ? "selected" : ""}>${escapeHtml(t("email_security_starttls"))}</option>
                    <option value="ssl" ${sec === "ssl" ? "selected" : ""}>${escapeHtml(t("email_security_ssl"))}</option>
                    <option value="none" ${sec === "none" ? "selected" : ""}>${escapeHtml(t("email_security_none"))}</option>
                </select>
            </div>
        </div>
        <div class="form-row">
            <div class="form-group">
                <label>${escapeHtml(t("email_smtp_user"))}</label>
                <input class="form-control" id="em-user" autocomplete="off" value="${escapeAttr(em.smtp_user || "")}">
            </div>
            <div class="form-group">
                <label>${escapeHtml(t("email_smtp_password"))}</label>
                <input class="form-control" id="em-pass" type="password" autocomplete="new-password" value="${escapeAttr(em.smtp_password || "")}">
            </div>
        </div>
        <div class="form-row">
            <div class="form-group">
                <label>${escapeHtml(t("email_from"))}</label>
                <input class="form-control" id="em-from" placeholder="zfs-tool@example.com" value="${escapeAttr(em.from_address || "")}">
            </div>
            <div class="form-group">
                <label>${escapeHtml(t("email_to"))}</label>
                <input class="form-control" id="em-to" placeholder="admin@example.com, ops@example.com" value="${escapeAttr(em.to_addresses || "")}">
            </div>
        </div>
        <div class="btn-group" style="margin-top:8px">
            <button class="btn btn-sm btn-success" id="em-test-btn">${escapeHtml(t("send_test"))}</button>
        </div>
        <p style="margin-top:10px;font-size:12px;color:var(--text-secondary)">
            ${escapeHtml(t("email_help"))}<br>
            <span style="opacity:0.8">${escapeHtml(t("email_to_hint"))}</span>
        </p>
    `;
    emCard.appendChild(emBody);
    container.appendChild(emCard);

    // Webhook card -- generic JSON to anything that takes it. The body is an
    // editable template; the preset buttons only fill the textarea.
    const wh = config.webhook || {};
    const whPresets = config.webhook_presets || {};
    const whCard = h("div", { className: "card" });
    whCard.appendChild(h("div", { className: "card-header" }, [
        h("span", {}, t("webhook")),
        h("span", { className: `badge ${wh.enabled ? "badge-online" : "badge-offline"}` },
          wh.enabled ? t("enabled") : t("disabled")),
    ]));
    const whBody = h("div", { className: "card-body" });
    const whPlaceholders = ["title", "message", "event", "state", "severity", "state_code",
        "priority", "host", "key", "timestamp", "version", "pdf_filename", "pdf_base64"]
        .map(p => `<code>{{${p}}}</code>`).join(" ");
    whBody.innerHTML = `
        <div class="form-group">
            <label class="checkbox-label">
                <input type="checkbox" id="wh-enabled" ${wh.enabled ? "checked" : ""}>
                ${escapeHtml(t("enable_webhook"))}
            </label>
        </div>
        <div class="form-group">
            <label>${escapeHtml(t("wh_url"))}</label>
            <input class="form-control" id="wh-url" placeholder="https://n8n.example.com/webhook/zfs" value="${escapeAttr(wh.url || "")}">
        </div>
        <div class="form-group">
            <label>${escapeHtml(t("wh_headers"))}</label>
            <textarea class="form-control" id="wh-headers" rows="2" style="font-family:monospace;font-size:12px" placeholder="Authorization: Bearer …">${escapeHtml(wh.headers || "")}</textarea>
        </div>
        <div class="form-group">
            <label>${escapeHtml(t("wh_template"))}</label>
            <div class="btn-group" style="margin:4px 0 6px">
                <button class="btn btn-sm" data-wh-preset="generic">${escapeHtml(t("wh_preset_generic"))}</button>
                <button class="btn btn-sm" data-wh-preset="slack">${escapeHtml(t("wh_preset_slack"))}</button>
            </div>
            <textarea class="form-control" id="wh-template" rows="12" spellcheck="false" style="font-family:monospace;font-size:12px">${escapeHtml(wh.template || whPresets.generic || "")}</textarea>
            <p style="margin-top:6px;font-size:12px;color:var(--text-secondary)"><b>${escapeHtml(t("wh_placeholders"))}:</b> ${whPlaceholders}</p>
        </div>
        <div class="form-group">
            <label class="checkbox-label">
                <input type="checkbox" id="wh-attach-pdf" ${wh.attach_pdf ? "checked" : ""}>
                ${escapeHtml(t("wh_attach_pdf"))}
            </label>
        </div>
        <div class="btn-group" style="margin-top:8px">
            <button class="btn btn-sm" id="wh-preview-btn">${escapeHtml(t("wh_preview"))}</button>
            <button class="btn btn-sm btn-success" id="wh-test-btn">${escapeHtml(t("send_test"))}</button>
        </div>
        <pre id="wh-preview" style="display:none;margin-top:8px;font-size:12px;max-height:320px;overflow:auto"></pre>
        <p style="margin-top:10px;font-size:12px;color:var(--text-secondary)">${t("wh_help")}</p>
    `;
    whCard.appendChild(whBody);
    container.appendChild(whCard);

    // --- Event Configuration ---
    const evCard = h("div", { className: "card" });
    evCard.appendChild(h("div", { className: "card-header" }, t("event_config")));
    const evBody = h("div", { className: "card-body" });

    const eventLabels = {
        scrub_started: t("ev_scrub_started"),
        scrub_finished: t("ev_scrub_finished"),
        trim_started: t("ev_trim_started"),
        trim_finished: t("ev_trim_finished"),
        rollback: t("ev_rollback"),
        snapshot_created: t("ev_snapshot_created"),
        snapshot_deleted: t("ev_snapshot_deleted"),
        pool_error: t("ev_pool_error"),
        health_warning: t("ev_health_warning"),
        host_offline: t("ev_host_offline"),
        auto_snapshot: t("ev_auto_snapshot"),
        ai_report: t("ev_ai_report"),
        replication_lag: t("ev_replication_lag"),
        host_backup_failed: t("ev_host_backup_failed"),
        backup_cycle: t("ev_backup_cycle"),
    };

    const evGrid = h("div", { className: "grid grid-3" });
    for (const [key, label] of Object.entries(eventLabels)) {
        const checked = config.events?.[key] !== false;
        const item = h("div", { style: "padding:6px 0" });
        item.innerHTML = `
            <label class="checkbox-label">
                <input type="checkbox" class="ev-checkbox" data-event="${key}" ${checked ? "checked" : ""}>
                ${escapeHtml(label)}
            </label>
        `;
        evGrid.appendChild(item);
    }
    evBody.appendChild(evGrid);
    evCard.appendChild(evBody);
    container.appendChild(evCard);

    // --- Capacity thresholds -------------------------------------------------
    // Which fill level triggers health_warning. ZFS gets uncomfortable well
    // before it is full and snapshots eat the rest quickly, so this is worth
    // setting per environment instead of being hardcoded.
    const th = config.thresholds || {};
    const thCard = h("div", { className: "card", style: "margin-top:16px" });
    thCard.appendChild(h("div", { className: "card-header" }, t("thresholds_title")));
    const thBody = h("div", { className: "card-body" });
    thBody.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" },
        t("thresholds_intro")));
    const numInp = (id, val, max = "100") => {
        const i = h("input", { type: "number", className: "form-input", id,
                               min: "1", max, style: "max-width:120px" });
        i.value = String(val);
        return i;
    };
    const thField = (label, input) => h("div", {}, [
        h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" },
            label),
        input,
    ]);
    thBody.appendChild(h("div", { style: "display:flex;gap:16px;flex-wrap:wrap" }, [
        h("div", {}, [h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" },
            t("threshold_warn")), numInp("cap-warn", th.capacity_warn_pct ?? 70)]),
        h("div", {}, [h("label", { style: "display:block;font-size:12px;color:var(--text-secondary);margin-bottom:3px" },
            t("threshold_crit")), numInp("cap-crit", th.capacity_crit_pct ?? 80)]),
    ]));
    thBody.appendChild(h("p", { className: "muted", style: "font-size:12px;margin:14px 0 6px" },
        t("threshold_backup_intro")));
    thBody.appendChild(h("div", { style: "display:flex;gap:16px;flex-wrap:wrap" }, [
        thField(t("threshold_bk_warn"), numInp("bk-warn", th.backup_warn_hours ?? 36, "8760")),
        thField(t("threshold_bk_crit"), numInp("bk-crit", th.backup_crit_hours ?? 168, "8760")),
    ]));
    thCard.appendChild(thBody);
    container.appendChild(thCard);

    // --- Save Button ---
    const saveBar = h("div", { style: "margin-top:16px;display:flex;gap:8px" });
    saveBar.appendChild(h("button", { className: "btn btn-primary", id: "notify-save-btn" }, t("save_config")));
    container.appendChild(saveBar);

    setContent(container);

    // --- Wire up buttons ---
    document.getElementById("tg-test-btn").addEventListener("click", async () => {
        const token = document.getElementById("tg-token").value.trim();
        const chatId = document.getElementById("tg-chat-id").value.trim();
        if (!token || !chatId) { toast(t("token_chatid_required"), "error"); return; }
        const r = await API.post("/api/notifications/test/telegram", { bot_token: token, chat_id: chatId });
        toast(r.success ? t("tg_test_sent") : t("tg_failed", r.detail || t("error")),
            r.success ? "success" : "error");
    });

    document.getElementById("gt-test-btn").addEventListener("click", async () => {
        const url = document.getElementById("gt-url").value.trim();
        const token = document.getElementById("gt-token").value.trim();
        if (!url || !token) { toast(t("url_token_required"), "error"); return; }
        const r = await API.post("/api/notifications/test/gotify", { url, token });
        toast(r.success ? t("gt_test_sent") : t("gt_failed", r.detail || t("error")),
            r.success ? "success" : "error");
    });

    document.getElementById("mx-test-btn").addEventListener("click", async () => {
        const homeserver = document.getElementById("mx-homeserver").value.trim();
        const accessToken = document.getElementById("mx-token").value.trim();
        const roomId = document.getElementById("mx-room").value.trim();
        if (!homeserver || !accessToken || !roomId) { toast(t("mx_fields_required"), "error"); return; }
        const r = await API.post("/api/notifications/test/matrix", { homeserver, access_token: accessToken, room_id: roomId });
        toast(r.success ? t("mx_test_sent") : t("mx_failed", r.detail || t("error")),
            r.success ? "success" : "error");
    });

    // Webhook: presets fill the textarea, preview renders server-side (same
    // renderer as delivery, nothing is sent), test delivers the sample event.
    const _whCfg = () => ({
        url: document.getElementById("wh-url").value.trim(),
        headers: document.getElementById("wh-headers").value,
        template: document.getElementById("wh-template").value,
        attach_pdf: document.getElementById("wh-attach-pdf").checked,
    });
    document.querySelectorAll("[data-wh-preset]").forEach(btn => {
        btn.addEventListener("click", () => {
            const tpl = whPresets[btn.dataset.whPreset];
            if (tpl) document.getElementById("wh-template").value = tpl;
        });
    });
    document.getElementById("wh-preview-btn").addEventListener("click", async () => {
        const pre = document.getElementById("wh-preview");
        const r = await API.post("/api/notifications/webhook/preview", { template: _whCfg().template });
        pre.style.display = "block";
        pre.textContent = r.success
            ? `${t("wh_preview_title")}\n\n${JSON.stringify(r.body, null, 2)}`
            : t("wh_template_invalid", r.detail || r.error || t("error"));
    });
    document.getElementById("wh-test-btn").addEventListener("click", async () => {
        const cfg = _whCfg();
        if (!cfg.url) { toast(t("wh_url_required"), "error"); return; }
        const r = await API.post("/api/notifications/test/webhook", cfg);
        toast(r.success ? t("wh_test_sent") : t("wh_failed", r.detail || t("error")),
            r.success ? "success" : "error");
    });
    document.getElementById("em-test-btn").addEventListener("click", async () => {
        const payload = {
            smtp_host: document.getElementById("em-host").value.trim(),
            smtp_port: parseInt(document.getElementById("em-port").value) || 587,
            smtp_user: document.getElementById("em-user").value.trim(),
            smtp_password: document.getElementById("em-pass").value,
            from_address: document.getElementById("em-from").value.trim(),
            to_addresses: document.getElementById("em-to").value.trim(),
            security: document.getElementById("em-security").value,
        };
        if (!payload.smtp_host || !payload.from_address || !payload.to_addresses) {
            toast(t("email_fields_required"), "error"); return;
        }
        const r = await API.post("/api/notifications/test/email", payload);
        toast(r.success ? t("email_test_sent") : t("email_failed", r.detail || t("error")),
            r.success ? "success" : "error");
    });

    document.getElementById("notify-save-btn").addEventListener("click", async () => {
        const events = {};
        document.querySelectorAll(".ev-checkbox").forEach(cb => {
            events[cb.dataset.event] = cb.checked;
        });
        const newConfig = {
            telegram: {
                enabled: document.getElementById("tg-enabled").checked,
                bot_token: document.getElementById("tg-token").value.trim(),
                chat_id: document.getElementById("tg-chat-id").value.trim(),
            },
            gotify: {
                enabled: document.getElementById("gt-enabled").checked,
                url: document.getElementById("gt-url").value.trim(),
                token: document.getElementById("gt-token").value.trim(),
            },
            matrix: {
                enabled: document.getElementById("mx-enabled").checked,
                homeserver: document.getElementById("mx-homeserver").value.trim(),
                access_token: document.getElementById("mx-token").value.trim(),
                room_id: document.getElementById("mx-room").value.trim(),
            },
            email: {
                enabled: document.getElementById("em-enabled").checked,
                smtp_host: document.getElementById("em-host").value.trim(),
                smtp_port: parseInt(document.getElementById("em-port").value) || 587,
                smtp_user: document.getElementById("em-user").value.trim(),
                smtp_password: document.getElementById("em-pass").value,
                from_address: document.getElementById("em-from").value.trim(),
                to_addresses: document.getElementById("em-to").value.trim(),
                security: document.getElementById("em-security").value,
            },
            webhook: {
                enabled: document.getElementById("wh-enabled").checked,
                url: document.getElementById("wh-url").value.trim(),
                headers: document.getElementById("wh-headers").value,
                template: document.getElementById("wh-template").value,
                attach_pdf: document.getElementById("wh-attach-pdf").checked,
            },
            events,
            thresholds: {
                capacity_warn_pct: parseInt(document.getElementById("cap-warn").value) || 70,
                capacity_crit_pct: parseInt(document.getElementById("cap-crit").value) || 80,
                backup_warn_hours: parseInt(document.getElementById("bk-warn").value) || 36,
                backup_crit_hours: parseInt(document.getElementById("bk-crit").value) || 168,
            },
        };
        const r = await API.post("/api/notifications/config", newConfig);
        toast(r.message || t("saved"), r.success ? "success" : "error");
        viewNotifications();
    });
}

// ---------------------------------------------------------------------------
// Simple markdown renderer for AI reports
// ---------------------------------------------------------------------------
function renderMarkdown(text) {
    if (!text) return "";
    let html = escapeHtml(text);
    // Code blocks
    html = html.replace(/```([\s\S]*?)```/g, '<pre style="background:var(--bg-secondary);padding:12px;border-radius:6px;overflow-x:auto;font-size:13px"><code>$1</code></pre>');
    // Bold
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    // Italic
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
    // Section headings carrying a status tag: "## [OK] 1. Title" ->
    // colored dot + status-colored heading. Handled before the generic
    // header rules so the tag is consumed here.
    const _statusColor = (raw) => {
        const r = raw.toLowerCase();
        const s = r.startsWith("crit") ? "crit" : r.startsWith("warn") ? "warn" : "ok";
        return { crit: "#cf222e", warn: "#d29922", ok: "#2ea44f" }[s];
    };
    html = html.replace(/^(#{1,4})\s*\[(OK|WARN|WARNING|CRIT|CRITICAL)\]\s*(.+)$/gim, (m, hashes, st, title) => {
        const color = _statusColor(st);
        const dot = `<span style="display:inline-block;width:11px;height:11px;border-radius:50%;background:${color};margin-right:8px;vertical-align:middle"></span>`;
        const lvl = hashes.length;
        const tag = lvl >= 3 ? "h4" : "h3";
        const margin = lvl >= 3 ? "16px 0 6px" : "18px 0 8px";
        return `<${tag} style="color:${color};margin:${margin}">${dot}${title}</${tag}>`;
    });
    // Headers (untagged)
    html = html.replace(/^#### (.+)$/gm, '<h5 style="color:var(--accent);margin:12px 0 4px">$1</h5>');
    html = html.replace(/^### (.+)$/gm, '<h4 style="color:var(--accent);margin:16px 0 6px">$1</h4>');
    html = html.replace(/^## (.+)$/gm, '<h3 style="color:var(--accent);margin:18px 0 8px">$1</h3>');
    html = html.replace(/^# (.+)$/gm, '<h3 style="color:var(--accent);margin:20px 0 8px;font-size:1.3em">$1</h3>');
    // Horizontal rule
    html = html.replace(/^---$/gm, '<hr style="border-color:var(--border);margin:16px 0">');
    // Bullet lists
    html = html.replace(/^[\-\*] (.+)$/gm, '<li style="margin-left:18px;line-height:1.8">$1</li>');
    // Numbered lists
    html = html.replace(/^\d+\. (.+)$/gm, '<li style="margin-left:18px;line-height:1.8;list-style-type:decimal">$1</li>');
    // Line breaks
    html = html.replace(/\n/g, '<br>');
    // Clean up <br> after block elements
    html = html.replace(/<\/h[345]><br>/g, '</h3>');
    html = html.replace(/<\/li><br>/g, '</li>');
    html = html.replace(/<\/pre><br>/g, '</pre>');
    html = html.replace(/<hr[^>]*><br>/g, '<hr style="border-color:var(--border);margin:16px 0">');
    return html;
}

// Report Logo card body: preview of whichever logo the next PDF header would
// actually use (custom upload, or the tool's own), plus upload/remove. A
// plain <form>-less file input + manual FormData fetch, since this is the
// only binary upload in the app -- API.post's JSON body would be the wrong
// shape here, and the browser must set its own multipart boundary, so the
// Content-Type header is deliberately NOT set (only the CSRF header is).
async function _renderLogoCard(mount) {
    let status;
    try { status = await API.get("/api/ai/report-logo/status"); }
    catch (e) { status = { has_custom_logo: false }; }
    const hasCustom = !!status.has_custom_logo;

    mount.innerHTML = "";
    mount.appendChild(h("p", { className: "muted", style: "font-size:12px;margin-top:0" }, t("ai_logo_intro")));

    const previewRow = h("div", { style: "display:flex;align-items:center;gap:14px;margin-bottom:12px" });
    // Cache-busted so a fresh upload replaces the preview immediately instead
    // of showing the browser's cached copy of the old one.
    const img = h("img", {
        src: `/api/ai/report-logo?t=${Date.now()}`,
        style: "max-height:44px;max-width:160px;background:#fff;border-radius:4px;padding:4px;border:1px solid var(--border)",
        onerror: (e) => { e.target.style.display = "none"; },
    });
    previewRow.appendChild(img);
    previewRow.appendChild(h("span", { style: "font-size:13px;color:var(--text-secondary)" },
        hasCustom ? t("ai_logo_custom_active") : t("ai_logo_default_active")));
    mount.appendChild(previewRow);

    const row = h("div", { style: "display:flex;align-items:center;gap:10px;flex-wrap:wrap" });
    const fileInput = h("input", { type: "file", id: "ai-logo-file",
                                   accept: "image/png,image/jpeg,image/webp,image/gif,image/bmp" });
    const uploadBtn = h("button", { className: "btn btn-sm btn-primary" }, t("ai_logo_upload_btn"));
    row.appendChild(fileInput);
    row.appendChild(uploadBtn);
    if (hasCustom) {
        const removeBtn = h("button", { className: "btn btn-sm btn-danger" }, t("ai_logo_remove_btn"));
        removeBtn.onclick = async () => {
            removeBtn.disabled = true;
            const r = await API.del("/api/ai/report-logo", {});
            toast(r.message, r.success ? "success" : "error");
            _renderLogoCard(mount);
        };
        row.appendChild(removeBtn);
    }
    mount.appendChild(row);

    uploadBtn.onclick = async () => {
        const file = fileInput.files[0];
        if (!file) { toast(t("ai_logo_pick_file"), "error"); return; }
        uploadBtn.disabled = true;
        uploadBtn.textContent = t("saving");
        try {
            const fd = new FormData();
            fd.append("logo", file);
            const resp = await fetch("/api/ai/report-logo", {
                method: "POST",
                headers: { "X-CSRF-Token": _csrfToken },
                body: fd,
            });
            const r = await resp.json();
            toast(r.message, r.success ? "success" : "error");
            if (r.success) { _renderLogoCard(mount); return; }
        } catch (e) {
            toast(e.message || t("ai_logo_upload_btn"), "error");
        }
        uploadBtn.disabled = false;
        uploadBtn.textContent = t("ai_logo_upload_btn");
    };
}

// ---------------------------------------------------------------------------
// AI Reports view
// ---------------------------------------------------------------------------
async function viewAI() {
    if (!currentHost) {
        setContent(h("div", { className: "page-header" }, [
            h("h2", {}, t("ai_reports")),
            h("p", { style: "color:var(--text-secondary)" }, t("select_host_first")),
        ]));
        return;
    }

    setContent(loading());
    const config = await API.get("/api/ai/config");
    const reports = await API.get("/api/ai/reports");

    const container = h("div");

    // Header
    container.appendChild(h("div", { className: "page-header" }, [
        h("h2", {}, t("ai_reports")),
        h("p", {}, t("ai_subtitle")),
    ]));

    // ---- Card 1: Provider Configuration ----
    const provCard = h("div", { className: "card" });
    provCard.appendChild(h("div", { className: "card-header" }, t("ai_provider_config")));
    const provBody = h("div", { className: "card-body" });

    const activeProvider = config.provider || "openai";
    const oai = config.openai || {};
    const ant = config.anthropic || {};
    const oll = config.ollama || {};
    const cust = config.custom || {};

    provBody.innerHTML = `
        <div class="grid grid-2" style="gap:16px">
            <div style="grid-column:1/-1">
                <label>${escapeHtml(t("ai_provider"))}</label>
                <select id="ai-provider" class="form-control" style="margin-top:4px">
                    <option value="openai" ${activeProvider === "openai" ? "selected" : ""}>${escapeHtml(t("ai_provider_openai"))}</option>
                    <option value="anthropic" ${activeProvider === "anthropic" ? "selected" : ""}>${escapeHtml(t("ai_provider_anthropic"))}</option>
                    <option value="ollama" ${activeProvider === "ollama" ? "selected" : ""}>${escapeHtml(t("ai_provider_ollama"))}</option>
                    <option value="custom" ${activeProvider === "custom" ? "selected" : ""}>${escapeHtml(t("ai_provider_custom"))}</option>
                </select>
            </div>

            <!-- OpenAI fields -->
            <div id="ai-fields-openai" class="ai-provider-fields" style="grid-column:1/-1;display:${activeProvider === "openai" ? "block" : "none"}">
                <div class="grid grid-2" style="gap:12px">
                    <div>
                        <label>${escapeHtml(t("ai_api_key"))}</label>
                        <input id="ai-oai-key" class="form-control" type="password" value="${escapeAttr(oai.api_key || "")}" style="margin-top:4px">
                    </div>
                    <div>
                        <label>${escapeHtml(t("ai_model"))}</label>
                        <input id="ai-oai-model" class="form-control" value="${escapeAttr(oai.model || "gpt-4o-mini")}" style="margin-top:4px">
                    </div>
                    <div style="grid-column:1/-1">
                        <label>${escapeHtml(t("ai_base_url"))}</label>
                        <input id="ai-oai-url" class="form-control" value="${escapeAttr(oai.base_url || "https://api.openai.com/v1")}" style="margin-top:4px">
                    </div>
                </div>
            </div>

            <!-- Anthropic fields -->
            <div id="ai-fields-anthropic" class="ai-provider-fields" style="grid-column:1/-1;display:${activeProvider === "anthropic" ? "block" : "none"}">
                <div class="grid grid-2" style="gap:12px">
                    <div>
                        <label>${escapeHtml(t("ai_api_key"))}</label>
                        <input id="ai-ant-key" class="form-control" type="password" value="${escapeAttr(ant.api_key || "")}" style="margin-top:4px">
                    </div>
                    <div>
                        <label>${escapeHtml(t("ai_model"))}</label>
                        <input id="ai-ant-model" class="form-control" value="${escapeAttr(ant.model || "claude-sonnet-4-20250514")}" style="margin-top:4px">
                    </div>
                </div>
            </div>

            <!-- Ollama fields -->
            <div id="ai-fields-ollama" class="ai-provider-fields" style="grid-column:1/-1;display:${activeProvider === "ollama" ? "block" : "none"}">
                <div class="grid grid-2" style="gap:12px">
                    <div>
                        <label>${escapeHtml(t("ai_base_url"))}</label>
                        <input id="ai-oll-url" class="form-control" value="${escapeAttr(oll.base_url || "http://localhost:11434")}" style="margin-top:4px">
                    </div>
                    <div>
                        <label>${escapeHtml(t("ai_model"))}</label>
                        <div style="display:flex;gap:6px;margin-top:4px">
                            <select id="ai-oll-model" class="form-control" style="flex:1">
                                <option value="${escapeAttr(oll.model || "llama3")}" selected>${escapeHtml(oll.model || "llama3")}</option>
                            </select>
                            <button class="btn btn-sm" id="ai-oll-refresh" title="${escapeAttr(t("ai_ollama_refresh"))}" style="white-space:nowrap">${escapeHtml(t("ai_ollama_refresh"))}</button>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Custom fields -->
            <div id="ai-fields-custom" class="ai-provider-fields" style="grid-column:1/-1;display:${activeProvider === "custom" ? "block" : "none"}">
                <div class="grid grid-2" style="gap:12px">
                    <div style="grid-column:1/-1">
                        <label>${escapeHtml(t("ai_base_url"))}</label>
                        <input id="ai-cust-url" class="form-control" value="${escapeAttr(cust.base_url || "")}" placeholder="https://your-api.example.com/v1" style="margin-top:4px">
                    </div>
                    <div>
                        <label>${escapeHtml(t("ai_api_key"))}</label>
                        <input id="ai-cust-key" class="form-control" type="password" value="${escapeAttr(cust.api_key || "")}" style="margin-top:4px">
                    </div>
                    <div>
                        <label>${escapeHtml(t("ai_model"))}</label>
                        <input id="ai-cust-model" class="form-control" value="${escapeAttr(cust.model || "")}" style="margin-top:4px">
                    </div>
                </div>
            </div>

            <!-- System prompt -->
            <div style="grid-column:1/-1">
                <div style="display:flex;justify-content:space-between;align-items:center">
                    <label>${escapeHtml(t("ai_system_prompt"))}</label>
                    <button class="btn btn-xs" id="ai-prompt-reset" style="font-size:11px;padding:2px 8px">${escapeHtml(t("ai_prompt_reset"))}</button>
                </div>
                <textarea id="ai-system-prompt" class="form-control" rows="6" style="margin-top:4px;font-size:12px;font-family:monospace">${escapeHtml((() => {
                            const sp = (config.system_prompt || "").trim();
                            const defEn = (config.default_system_prompt_en || "").trim();
                            const defDe = (config.default_system_prompt_de || "").trim();
                            if (!sp || sp === defEn || sp === defDe) return getLang() === "de" ? defDe : defEn;
                            return sp;
                        })())}</textarea>
                <small style="color:var(--text-secondary)">${escapeHtml(t("ai_system_prompt_hint"))}</small>
            </div>
        </div>

        <div style="margin-top:16px;display:flex;gap:10px">
            <button class="btn btn-sm" id="ai-test-btn">${escapeHtml(t("ai_test_connection"))}</button>
            <button class="btn btn-sm btn-primary" id="ai-save-btn">${escapeHtml(t("ai_save_config"))}</button>
            <span id="ai-test-result" style="font-size:13px;padding-top:6px"></span>
        </div>
    `;
    provCard.appendChild(provBody);
    container.appendChild(provCard);

    // ---- Card 1b: Report Logo ----
    // Self-contained (own body element, own listeners) so it can refresh
    // itself in place after an upload/remove instead of reloading the whole
    // settings page and losing whatever else was being edited.
    const logoCard = h("div", { className: "card", style: "margin-top:16px" });
    logoCard.appendChild(h("div", { className: "card-header" }, t("ai_logo_card")));
    const logoBody = h("div", { className: "card-body" }, loading());
    logoCard.appendChild(logoBody);
    container.appendChild(logoCard);

    // ---- Card 2a: Combined-report schedule (independent block) ----
    // Lifted out of the per-host card into its own card so the user can
    // see at a glance whether the all-hosts schedule is enabled --
    // previously both fieldsets shared one card which led to users
    // toggling the per-host one and assuming the combined one was on.
    const sched = config.schedule || {};
    const schedules = config.schedules || {};
    const hostSched = schedules[currentHost] || { enabled: false, interval: "daily", hour: 6, weekday: 0 };
    const weekdays = t("ai_weekdays").split(",");
    const mkWeekdayOpts = (sel) => weekdays.map((d, i) =>
        `<option value="${i}" ${sel === i ? "selected" : ""}>${escapeHtml(d)}</option>`
    ).join("");

    const allSchedCard = h("div", { className: "card", style: "margin-top:16px" });
    allSchedCard.appendChild(h("div", { className: "card-header" }, t("ai_schedule_all_hosts_card")));
    const allSchedBody = h("div", { className: "card-body" });
    allSchedBody.innerHTML = `
        <p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px">
            ${escapeHtml(t("ai_schedule_all_hosts_intro"))}
        </p>
        <div class="grid grid-2" style="gap:14px">
            <div style="grid-column:1/-1">
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
                    <input type="checkbox" id="ai-sched-enabled" ${sched.enabled ? "checked" : ""}>
                    <span><b>${escapeHtml(t("ai_schedule_enable"))}</b> &mdash; ${escapeHtml(t("ai_schedule_all_hosts_enable_hint"))}</span>
                </label>
            </div>
            <div>
                <label>${escapeHtml(t("ai_schedule_interval"))}</label>
                <select id="ai-sched-interval" class="form-control" style="margin-top:4px">
                    <option value="daily" ${sched.interval === "daily" ? "selected" : ""}>${escapeHtml(t("ai_schedule_daily"))}</option>
                    <option value="weekly" ${sched.interval === "weekly" ? "selected" : ""}>${escapeHtml(t("ai_schedule_weekly"))}</option>
                </select>
            </div>
            <div>
                <label>${escapeHtml(t("ai_schedule_hour"))}</label>
                <input id="ai-sched-hour" class="form-control" type="number" min="0" max="23" value="${sched.hour ?? 6}" style="margin-top:4px">
            </div>
            <div id="ai-weekday-row" style="${sched.interval === "weekly" ? "" : "display:none"}">
                <label>${escapeHtml(t("ai_schedule_weekday"))}</label>
                <select id="ai-sched-weekday" class="form-control" style="margin-top:4px">${mkWeekdayOpts(sched.weekday)}</select>
            </div>
        </div>
        <div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-sm" id="ai-test-all">${escapeHtml(t("ai_schedule_test_all"))}</button>
            <span id="ai-test-all-status" style="font-size:12px;color:var(--text-secondary)"></span>
        </div>
    `;
    allSchedCard.appendChild(allSchedBody);
    container.appendChild(allSchedCard);

    // ---- Card 2b: Per-host schedule ----
    const hostSchedCard = h("div", { className: "card", style: "margin-top:16px" });
    hostSchedCard.appendChild(h("div", { className: "card-header" },
        t("ai_schedule_this_host_card") + " — " + (currentHost || "?")));
    const hostSchedBody = h("div", { className: "card-body" });
    hostSchedBody.innerHTML = `
        <p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px">
            ${escapeHtml(t("ai_schedule_this_host_intro"))}
        </p>
        <div class="grid grid-2" style="gap:14px">
            <div style="grid-column:1/-1">
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
                    <input type="checkbox" id="ai-hsched-enabled" ${hostSched.enabled ? "checked" : ""}>
                    <span><b>${escapeHtml(t("ai_schedule_enable"))}</b> &mdash; ${escapeHtml(t("ai_schedule_this_host_enable_hint")).replace("{host}", escapeHtml(currentHost || "?"))}</span>
                </label>
            </div>
            <div>
                <label>${escapeHtml(t("ai_schedule_interval"))}</label>
                <select id="ai-hsched-interval" class="form-control" style="margin-top:4px">
                    <option value="daily" ${hostSched.interval === "daily" ? "selected" : ""}>${escapeHtml(t("ai_schedule_daily"))}</option>
                    <option value="weekly" ${hostSched.interval === "weekly" ? "selected" : ""}>${escapeHtml(t("ai_schedule_weekly"))}</option>
                </select>
            </div>
            <div>
                <label>${escapeHtml(t("ai_schedule_hour"))}</label>
                <input id="ai-hsched-hour" class="form-control" type="number" min="0" max="23" value="${hostSched.hour ?? 6}" style="margin-top:4px">
            </div>
            <div id="ai-hweekday-row" style="${hostSched.interval === "weekly" ? "" : "display:none"}">
                <label>${escapeHtml(t("ai_schedule_weekday"))}</label>
                <select id="ai-hsched-weekday" class="form-control" style="margin-top:4px">${mkWeekdayOpts(hostSched.weekday)}</select>
            </div>
        </div>
        <div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-sm" id="ai-test-host">${escapeHtml(t("ai_schedule_test_host"))}</button>
            <span id="ai-test-host-status" style="font-size:12px;color:var(--text-secondary)"></span>
        </div>
    `;
    hostSchedCard.appendChild(hostSchedBody);
    container.appendChild(hostSchedCard);

    // ---- Card 2c: Notifications-on-report (global) ----
    const notifCard = h("div", { className: "card", style: "margin-top:16px" });
    notifCard.appendChild(h("div", { className: "card-header" }, t("ai_notify_card")));
    const notifBody = h("div", { className: "card-body" });
    notifBody.innerHTML = `
        <p style="font-size:13px;color:var(--text-secondary);margin-bottom:10px">
            ${escapeHtml(t("ai_notify_card_intro"))}
        </p>
        <div>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
                <input type="checkbox" id="ai-notify-report" ${config.notify_on_report ? "checked" : ""}>
                ${escapeHtml(t("ai_notify_on_report"))}
            </label>
        </div>
        <div style="margin-top:6px">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
                <input type="checkbox" id="ai-attach-pdf" ${config.attach_pdf !== false ? "checked" : ""}>
                ${escapeHtml(t("ai_attach_pdf"))}
            </label>
        </div>
    `;
    notifCard.appendChild(notifBody);
    container.appendChild(notifCard);

    // Save bar right under the schedule/notification cards. The only other
    // save button lives at the top (in the provider card) and scrolls out of
    // view here -- so a user who toggles a schedule down here never saw it and
    // the change was silently lost (the schedules never ran, while "test now"
    // still worked because it fires immediately, independent of saved state).
    const schedSaveBar = h("div", { style: "margin-top:16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap" });
    schedSaveBar.appendChild(h("button", { className: "btn btn-primary", id: "ai-save-btn2" }, t("ai_save_config")));
    schedSaveBar.appendChild(h("span", { style: "font-size:12px;color:var(--text-secondary)" }, t("ai_sched_save_hint")));
    container.appendChild(schedSaveBar);

    // (the three cards above already added themselves to the container)

    // ---- Card 2d: Generate now ----
    // Lifted out of the Schedule card so the manual "make a report right
    // now" flow doesn't get visually buried under the cron settings -- and
    // so we can give the user a clear scope toggle (active host vs. all
    // hosts combined). The previous one-button layout silently always
    // sent host=currentHost, which made combined reports impossible from
    // the UI even though the backend has supported them all along.
    const genCard = h("div", { className: "card", style: "margin-top:16px" });
    genCard.appendChild(h("div", { className: "card-header" }, t("ai_generate_now")));
    const genBody = h("div", { className: "card-body" });
    genBody.innerHTML = `
        <p style="font-size:13px;color:var(--text-secondary);margin-bottom:14px">
            ${escapeHtml(t("ai_generate_intro"))}
        </p>
        <div class="grid grid-2" style="gap:14px;align-items:end">
            <div>
                <label>${escapeHtml(t("ai_generate_scope"))}</label>
                <select id="ai-gen-scope" class="form-control" style="margin-top:4px">
                    <option value="host" selected>
                        ${escapeHtml(t("ai_generate_scope_host"))} &mdash; ${escapeHtml(currentHost || "?")}
                    </option>
                    <option value="all">
                        ${escapeHtml(t("ai_generate_scope_all"))}
                    </option>
                </select>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:flex-end">
                <button class="btn" id="ai-export-raw-btn">${escapeHtml(t("ai_export_raw") || "Export Raw Data")}</button>
                <button class="btn btn-primary" id="ai-generate-btn">${escapeHtml(t("ai_generate_now"))}</button>
            </div>
        </div>
        <div style="margin-top:10px;font-size:13px">
            <span id="ai-generate-status"></span>
        </div>
    `;
    genCard.appendChild(genBody);
    container.appendChild(genCard);

    // ---- Card 3: Reports & Chat ----
    // Show:
    //   - reports that include the active host (per-host or combined),
    //   - any combined report covering more than one host (so a multi-host
    //     report is visible from any of its members), and
    //   - legacy reports without host info (compat with older entries).
    const hostReports = reports.filter(r => {
        if (!r.host_addresses) return true;
        if ((r.host_count || r.host_addresses.length) > 1) return true;
        return r.host_addresses.includes(currentHost);
    });

    const reportCard = h("div", { className: "card", style: "margin-top:16px" });
    reportCard.appendChild(h("div", { className: "card-header" }, t("ai_report_viewer")));
    const reportBody = h("div", { className: "card-body" });

    if (hostReports.length === 0) {
        reportBody.innerHTML = `<p style="color:var(--text-secondary)">${escapeHtml(t("ai_no_reports"))}</p>`;
    } else {
        // Tag combined / multi-host entries in the dropdown so the user can
        // tell at a glance which option produces a single-host vs an
        // all-hosts report.
        const labelFor = (rep) => {
            const n = rep.host_count || (rep.host_addresses ? rep.host_addresses.length : 0);
            const tag = n > 1
                ? ` · ${t("ai_report_combined_tag")} (${n})`
                : (rep.host_names && rep.host_names.length === 1 ? ` · ${rep.host_names[0]}` : "");
            return `${escapeHtml(rep.timestamp)} — ${escapeHtml(rep.provider)} (${escapeHtml(rep.model)})${escapeHtml(tag)}`;
        };
        let reportOpts = hostReports.map((r, i) =>
            `<option value="${i}">${labelFor(r)}</option>`
        ).join("");

        const firstReport = hostReports[0];
        const metaText = t("ai_report_meta", firstReport.timestamp, firstReport.provider, firstReport.model, firstReport.host_count || "?");

        reportBody.innerHTML = `
            <div style="display:flex;gap:10px;align-items:center;margin-bottom:12px">
                <select id="ai-report-select" class="form-control" style="flex:1">
                    ${reportOpts}
                </select>
                <button class="btn btn-sm" id="ai-pdf-btn" title="${escapeAttr(t("ai_download_pdf"))}">${escapeHtml(t("ai_download_pdf"))}</button>
            </div>
            <div id="ai-report-meta" style="font-size:12px;color:var(--text-secondary);margin-bottom:12px">${escapeHtml(metaText)}</div>
            <div id="ai-report-content" style="line-height:1.7;font-size:14px">${renderMarkdown(firstReport.content)}</div>

            <hr style="border-color:var(--border);margin:24px 0 16px">

            <h4 style="margin-bottom:8px;color:var(--accent)">${escapeHtml(t("ai_chat_title"))}</h4>
            <div style="display:flex;gap:8px">
                <input id="ai-chat-input" class="form-control" style="flex:1" placeholder="${escapeAttr(t("ai_chat_placeholder"))}">
                <button class="btn btn-primary" id="ai-chat-btn">${escapeHtml(t("ai_chat_send"))}</button>
            </div>
            <div id="ai-chat-response" style="margin-top:12px;font-size:14px;line-height:1.7"></div>
        `;
    }
    reportCard.appendChild(reportBody);
    container.appendChild(reportCard);

    setContent(container);
    _renderLogoCard(logoBody);

    // ---- Wire up event listeners ----

    // Provider toggle
    document.getElementById("ai-provider").addEventListener("change", (e) => {
        document.querySelectorAll(".ai-provider-fields").forEach(el => el.style.display = "none");
        const target = document.getElementById(`ai-fields-${e.target.value}`);
        if (target) target.style.display = "block";
    });

    // Weekly/daily toggle
    document.getElementById("ai-sched-interval").addEventListener("change", (e) => {
        document.getElementById("ai-weekday-row").style.display = e.target.value === "weekly" ? "" : "none";
    });
    document.getElementById("ai-hsched-interval").addEventListener("change", (e) => {
        document.getElementById("ai-hweekday-row").style.display = e.target.value === "weekly" ? "" : "none";
    });

    // Ollama model refresh
    document.getElementById("ai-oll-refresh").addEventListener("click", async () => {
        const btn = document.getElementById("ai-oll-refresh");
        const select = document.getElementById("ai-oll-model");
        const currentModel = select.value;
        btn.disabled = true;
        btn.textContent = "...";
        const baseUrl = document.getElementById("ai-oll-url").value.trim();
        const r = await API.post("/api/ai/ollama-models", { base_url: baseUrl });
        btn.disabled = false;
        btn.textContent = t("ai_ollama_refresh");
        if (r.success && r.models && r.models.length > 0) {
            select.innerHTML = r.models.map(m =>
                `<option value="${escapeAttr(m)}" ${m === currentModel ? "selected" : ""}>${escapeHtml(m)}</option>`
            ).join("");
            toast(t("ai_ollama_models_found", r.models.length), "success");
        } else {
            toast(t("ai_ollama_models_failed", r.error || "No models"), "error");
        }
    });

    // Test connection
    document.getElementById("ai-test-btn").addEventListener("click", async () => {
        const resultEl = document.getElementById("ai-test-result");
        resultEl.textContent = t("ai_testing");
        resultEl.style.color = "var(--text-secondary)";
        try {
            // Save config first so test uses current values
            await _saveAIConfig();
            const r = await API.post("/api/ai/test", {});
            if (r.success) {
                resultEl.textContent = t("ai_test_success", r.message || "OK");
                resultEl.style.color = "var(--success)";
            } else {
                resultEl.textContent = t("ai_test_failed", r.message || r.error || "Unknown");
                resultEl.style.color = "var(--danger)";
            }
        } catch (e) {
            resultEl.textContent = t("ai_test_failed", e.message || "Request failed");
            resultEl.style.color = "var(--danger)";
        }
    });

    // Save config
    for (const id of ["ai-save-btn", "ai-save-btn2"]) {
        document.getElementById(id).addEventListener("click", async () => {
            await _saveAIConfig();
            toast(t("ai_config_saved"), "success");
        });
    }

    // Reset system prompt to default
    document.getElementById("ai-prompt-reset").addEventListener("click", () => {
        const promptEl = document.getElementById("ai-system-prompt");
        promptEl.value = (getLang() === "de" ? config.default_system_prompt_de : config.default_system_prompt_en) || "";
    });

    // Per-card "Test now" buttons. Both run the same generate-report
    // pipeline as the scheduler -- including the notification dispatch --
    // so users can verify out-of-band that the channels actually receive
    // the configured combined / per-host report.
    function _bindScheduleTest(btnId, statusId, scope) {
        const btn = document.getElementById(btnId);
        const statusEl = document.getElementById(statusId);
        if (!btn || !statusEl) return;
        btn.addEventListener("click", async () => {
            btn.disabled = true;
            statusEl.style.color = "var(--text-secondary)";
            statusEl.textContent = scope === "all" ? t("ai_generating_all") : t("ai_generating");
            await _saveAIConfig();
            const lang = getLang();
            const payload = scope === "all" ? { lang } : { host: currentHost, lang };
            let kickoff;
            try {
                kickoff = await API.post("/api/ai/report", payload);
            } catch (e) {
                statusEl.style.color = "var(--danger)";
                statusEl.textContent = e.message || "failed";
                btn.disabled = false; return;
            }
            if (!kickoff || !kickoff.task_id) {
                statusEl.style.color = "var(--danger)";
                statusEl.textContent = (kickoff && kickoff.error) || "no task id";
                btn.disabled = false; return;
            }
            statusEl.textContent = t("ai_test_running_bg");
            const poll = async () => {
                let rec;
                try {
                    rec = await API.get("/api/ai/task?id=" + encodeURIComponent(kickoff.task_id));
                } catch (e) {
                    statusEl.style.color = "var(--danger)";
                    statusEl.textContent = e.message || "poll failed";
                    btn.disabled = false; return;
                }
                if (rec.status === "running") { setTimeout(poll, 2000); return; }
                btn.disabled = false;
                const res = rec.result || {};
                if (rec.status !== "done" || !res.success) {
                    statusEl.style.color = "var(--danger)";
                    statusEl.textContent = (res.error || rec.error || "failed");
                    return;
                }
                // Surface notification dispatch results -- this is the whole
                // point of the Test button: confirm whether email/matrix/etc.
                // received the report.
                const n = res.notify || {};
                if (!n.enabled) {
                    statusEl.style.color = "var(--text-secondary)";
                    statusEl.textContent = t("ai_test_done_notif_disabled");
                    return;
                }
                const channels = Object.keys(n.results || {});
                if (!channels.length) {
                    statusEl.style.color = "var(--warning, #d4a017)";
                    statusEl.textContent = t("ai_test_done_no_channels");
                    return;
                }
                const okCh = channels.filter(c => n.results[c].success);
                const failCh = channels.filter(c => !n.results[c].success);
                if (failCh.length === 0) {
                    statusEl.style.color = "var(--success, #1f8a4c)";
                    statusEl.textContent = t("ai_test_done_ok")
                        .replace("{n}", String(okCh.length))
                        .replace("{channels}", okCh.join(", "));
                } else {
                    statusEl.style.color = "var(--danger)";
                    statusEl.textContent = t("ai_test_done_partial")
                        .replace("{ok}", String(okCh.length))
                        .replace("{total}", String(channels.length))
                        .replace("{failed}", failCh.join(", "));
                }
            };
            poll();
        });
    }
    _bindScheduleTest("ai-test-all",  "ai-test-all-status",  "all");
    _bindScheduleTest("ai-test-host", "ai-test-host-status", "host");

    // Export raw data — follows the same scope toggle as Generate so the
    // user sees exactly the JSON the LLM would receive.
    document.getElementById("ai-export-raw-btn").addEventListener("click", () => {
        const scope = (document.getElementById("ai-gen-scope") || {}).value || "host";
        const url = scope === "all"
            ? "/api/ai/raw-data"
            : `/api/ai/raw-data?host=${encodeURIComponent(currentHost)}`;
        window.open(url, "_blank");
    });

    // Generate report — runs as a background task on the server, the client
    // polls for completion. The user can navigate away and the toast will
    // still arrive when the report is done.
    document.getElementById("ai-generate-btn").addEventListener("click", async () => {
        const btn = document.getElementById("ai-generate-btn");
        const statusEl = document.getElementById("ai-generate-status");
        const scope = (document.getElementById("ai-gen-scope") || {}).value || "host";
        btn.disabled = true;
        statusEl.textContent = scope === "all" ? t("ai_generating_all") : t("ai_generating");
        statusEl.style.color = "var(--text-secondary)";

        // Save config first so language/provider changes are applied
        await _saveAIConfig();

        const lang = getLang();
        // Empty/omitted host → backend collects ALL hosts (combined report).
        const payload = scope === "all" ? { lang } : { host: currentHost, lang };
        let kickoff;
        try {
            kickoff = await API.post("/api/ai/report", payload);
        } catch (e) {
            btn.disabled = false;
            statusEl.textContent = t("ai_report_failed", e.message || "Unknown");
            statusEl.style.color = "var(--danger)";
            return;
        }
        if (!kickoff || !kickoff.task_id) {
            btn.disabled = false;
            statusEl.textContent = t("ai_report_failed", (kickoff && kickoff.error) || "no task id");
            statusEl.style.color = "var(--danger)";
            return;
        }
        toast(t("ai_report_started"), "info");

        // Re-enable the button right away — the request is no longer hot.
        btn.disabled = false;
        statusEl.textContent = t("ai_report_running_bg");
        statusEl.style.color = "var(--text-secondary)";

        const taskId = kickoff.task_id;
        let interval = 2000;
        const started = Date.now();
        const poll = async () => {
            let rec;
            try {
                rec = await API.get("/api/ai/task?id=" + encodeURIComponent(taskId));
            } catch (e) {
                // Network blip — keep trying briefly, then give up.
                if (Date.now() - started > 10 * 60 * 1000) {
                    toast(t("ai_report_failed", e.message || "poll failed"), "error");
                    return;
                }
                setTimeout(poll, interval);
                return;
            }
            if (rec.status === "running") {
                if (Date.now() - started > 60 * 1000) interval = 5000;
                setTimeout(poll, interval);
                return;
            }
            // Done or error
            const res = rec.result || {};
            if (rec.status === "done" && res.success) {
                toast(t("ai_report_generated"), "success");
                // Refresh view only if user is still on the AI page; otherwise
                // they'll see the new report next time they open it.
                if (currentView === "ai") viewAI();
            } else {
                const msg = res.error || rec.error || "Unknown";
                toast(t("ai_report_failed", msg), "error");
                if (currentView === "ai") {
                    const stEl = document.getElementById("ai-generate-status");
                    if (stEl) {
                        stEl.textContent = t("ai_report_failed", msg);
                        stEl.style.color = "var(--danger)";
                    }
                }
            }
        };
        poll();
    });

    // Report selector + PDF
    if (hostReports.length > 0) {
        document.getElementById("ai-report-select").addEventListener("change", (e) => {
            const idx = parseInt(e.target.value);
            const rep = hostReports[idx];
            if (rep) {
                document.getElementById("ai-report-content").innerHTML = renderMarkdown(rep.content);
                document.getElementById("ai-report-meta").textContent =
                    t("ai_report_meta", rep.timestamp, rep.provider, rep.model, rep.host_count || "?");
            }
        });

        // PDF download
        document.getElementById("ai-pdf-btn").addEventListener("click", () => {
            const idx = parseInt(document.getElementById("ai-report-select").value);
            const rep = hostReports[idx];
            if (rep && rep.id) {
                window.open(`/api/ai/report/pdf/${rep.id}`, "_blank");
            }
        });

        // Chat
        const chatBtn = document.getElementById("ai-chat-btn");
        const chatInput = document.getElementById("ai-chat-input");
        if (chatBtn) {
            const sendChat = async () => {
                const question = chatInput.value.trim();
                if (!question) { toast(t("ai_chat_empty"), "error"); return; }
                const responseEl = document.getElementById("ai-chat-response");
                responseEl.innerHTML = `<span style="color:var(--text-secondary)">${escapeHtml(t("ai_chat_thinking"))}</span>`;
                chatBtn.disabled = true;

                const lang = getLang();
                const r = await API.post("/api/ai/chat", { question, host: currentHost, lang });
                chatBtn.disabled = false;
                if (r.success) {
                    responseEl.innerHTML = renderMarkdown(r.answer);
                } else {
                    responseEl.innerHTML = `<span style="color:var(--danger)">${escapeHtml(t("ai_chat_failed", r.error || "Unknown"))}</span>`;
                }
            };
            chatBtn.addEventListener("click", sendChat);
            chatInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter") sendChat();
            });
        }
    }
}

async function _saveAIConfig() {
    const provider = document.getElementById("ai-provider").value;

    // Build per-host schedule patch. We only touch the currentHost entry so
    // schedules for other hosts are preserved via a server-side merge.
    const existing = await API.get("/api/ai/config");
    const schedules = existing.schedules || {};
    const hostEnabled = document.getElementById("ai-hsched-enabled").checked;
    const hostCfg = {
        enabled: hostEnabled,
        interval: document.getElementById("ai-hsched-interval").value,
        hour: parseInt(document.getElementById("ai-hsched-hour").value) || 6,
        weekday: parseInt(document.getElementById("ai-hsched-weekday").value) || 0,
    };
    if (hostEnabled) {
        schedules[currentHost] = hostCfg;
    } else {
        // Keep disabled entry so UI values persist, but mark disabled
        schedules[currentHost] = hostCfg;
    }

    const newConfig = {
        provider,
        openai: {
            api_key: document.getElementById("ai-oai-key").value.trim(),
            model: document.getElementById("ai-oai-model").value.trim(),
            base_url: document.getElementById("ai-oai-url").value.trim(),
        },
        anthropic: {
            api_key: document.getElementById("ai-ant-key").value.trim(),
            model: document.getElementById("ai-ant-model").value.trim(),
        },
        ollama: {
            base_url: document.getElementById("ai-oll-url").value.trim(),
            model: document.getElementById("ai-oll-model").value.trim(),
        },
        custom: {
            base_url: document.getElementById("ai-cust-url").value.trim(),
            api_key: document.getElementById("ai-cust-key").value.trim(),
            model: document.getElementById("ai-cust-model").value.trim(),
        },
        schedule: {
            enabled: document.getElementById("ai-sched-enabled").checked,
            interval: document.getElementById("ai-sched-interval").value,
            hour: parseInt(document.getElementById("ai-sched-hour").value) || 6,
            weekday: parseInt(document.getElementById("ai-sched-weekday").value) || 0,
        },
        schedules,
        report_language: getLang(),
        notify_on_report: document.getElementById("ai-notify-report").checked,
        attach_pdf: document.getElementById("ai-attach-pdf").checked,
        system_prompt: document.getElementById("ai-system-prompt").value.trim(),
    };
    await API.post("/api/ai/config", newConfig);
}

function escapeAttr(s) {
    return (s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;")
                    .replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---------------------------------------------------------------------------
// Click actions carrying data: never as JavaScript inside an attribute.
//
// An onclick attribute built around escapeAttr(path) put a value into a JS
// string literal inside HTML. escapeAttr covered the HTML layer; the JS layer -- a quote or
// a backslash in a file name -- was open, and the names in the file-restore
// browser come straight from `ls` inside a guest. Anyone able to create a
// file in a guest could run code in the admin's session with one click.
//
// Now the element carries data-action (a name from the allowlist below) and
// data-args (a JSON array, HTML-escaped). One delegated listener reads the
// attributes back -- the browser decodes them, no JavaScript is ever parsed
// from the value -- and calls the handler. tests/test_security_stage1.py
// fails the build if the old pattern comes back.
// ---------------------------------------------------------------------------
const DATA_ACTIONS = new Set([
    "rollbackGuestSnap", "openFileRestore", "openVmFileRestore",
    "browseRestorePath", "previewRestoreFile", "restoreFile", "restoreDir",
    "mountZvolPartition", "browseZvolPath", "previewZvolFile", "downloadZvolFile",
    // The fixed handlers that used to be inline onclick attributes; with them
    // gone the CSP can say script-src 'self'.
    "navigate", "closeModal", "closeFileRestore", "closeVmRestore",
    "showPartitionSelect", "restoreBackView",
]);

// "Back" from a file preview to the listing it was opened from. Called with
// the clicked button as `this`.
function restoreBackView(which) {
    const prev = which === "zvol" ? window._prevZvolContent : window._prevRestoreContent;
    const box = this && this.parentElement && this.parentElement.parentElement;
    if (box && typeof prev === "string") box.innerHTML = prev;
}

function dataAction(name, ...args) {
    if (!DATA_ACTIONS.has(name)) throw new Error("unknown data action " + name);
    return `data-action="${escapeAttr(name)}" data-args="${escapeAttr(JSON.stringify(args))}"`;
}

document.addEventListener("click", (e) => {
    const el = e.target && e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el) return;
    const name = el.dataset.action;
    if (!DATA_ACTIONS.has(name) || typeof window[name] !== "function") return;
    let args;
    try { args = JSON.parse(el.dataset.args || "[]"); } catch (_) { return; }
    if (!Array.isArray(args)) return;
    e.preventDefault();
    window[name].apply(el, args);
});

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------
// Bumped on every open/close so a slow loader can tell whether the modal it
// started filling is still the one on screen (see openModalAsync).
let _modalSeq = 0;

function openModal(title, bodyHtml, onConfirm) {
    _modalSeq++;
    const overlay = document.getElementById("modal-overlay");
    document.getElementById("modal-title").textContent = title;
    document.getElementById("modal-body").innerHTML = bodyHtml;

    const footer = document.getElementById("modal-footer");
    footer.innerHTML = "";
    footer.appendChild(h("button", { className: "btn", onClick: closeModal }, t("close")));
    if (onConfirm) {
        footer.appendChild(h("button", { className: "btn btn-primary", onClick: onConfirm }, t("confirm")));
    }
    overlay.classList.add("active");
}

// Open a modal for data that still has to be fetched.
//
// Without this, an action like "pool history" awaited its request and only THEN
// opened the modal: nothing happened on screen for as long as the command took
// (zpool history on a pool with years of auto-snapshots is slow), and when the
// answer finally arrived the window popped up over whatever page the user had
// navigated to meanwhile. So: show the frame immediately, fill it afterwards,
// and drop the result if it no longer belongs to what is on screen.
//
// `loader` is an async function returning the body HTML. `hint` is an optional
// extra line explaining why this one can take a while. Returns whether the body
// was actually rendered, so callers that wire up controls afterwards can skip
// that when the result was discarded.
async function openModalAsync(title, loader, hint) {
    openModal(title, `<p class="muted">${escapeHtml(t("loading"))}</p>` +
        (hint ? `<p class="muted" style="font-size:12px">${escapeHtml(hint)}</p>` : ""));
    const seq = _modalSeq;          // this modal, not a later one
    const view = currentView;       // and this page
    let html;
    try {
        html = await loader();
    } catch (e) {
        html = `<p style="color:var(--danger)">${escapeHtml(e.message || t("failed"))}</p>`;
    }
    // Closed, replaced by another modal, or the user moved on -> stay silent.
    if (_modalSeq !== seq || currentView !== view) return false;
    document.getElementById("modal-body").innerHTML = html;
    return true;
}

function closeModal() {
    _modalSeq++;
    document.getElementById("modal-overlay").classList.remove("active");
    // Always unmount LXC restore session when modal closes
    if (_restoreSession && !_restoreSession._isZvol) {
        const session = _restoreSession;
        _restoreSession = null;
        API.post("/api/restore/unmount", { host: currentHost, clone_ds: session.clone_ds })
            .then(() => toast(t("restore_unmounted"), "success"))
            .catch(() => {});
    }
    // Always unmount Zvol restore session when modal closes
    if (_zvolRestoreSession) {
        const sess = _zvolRestoreSession;
        _zvolRestoreSession = null;
        _restoreSession = null;
        const payload = { host: currentHost, mount_path: sess.mount_path || "", zvol_dev: sess.zvol_dev || "" };
        API.post("/api/restore/zvol/unmount", payload)
            .then(() => toast(t("unmounted") || "Unmounted & cleaned up", "success"))
            .catch(() => {});
    }
}

// Escapes for text AND attribute context. The textContent/innerHTML trick
// left " and ' alone, and escapeHtml is used inside title="..." with stderr
// of a remote host in it -- one quote broke out of the attribute.
function escapeHtml(s) {
    return String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ---------------------------------------------------------------------------
// Host selector
// ---------------------------------------------------------------------------
async function loadHostSelector() {
    const hosts = await API.get("/api/hosts");
    const sel = document.getElementById("host-select");
    sel.innerHTML = `<option value="">${t("select_host")}</option>`;
    for (const h of hosts) {
        const opt = document.createElement("option");
        opt.value = h.address;
        opt.textContent = `${h.name} (${h.address})`;
        sel.appendChild(opt);
    }
    if (currentHost) sel.value = currentHost;
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
// Cleanup zvol sessions on tab close / refresh (best-effort, sendBeacon)
window.addEventListener("beforeunload", () => {
    if (_zvolRestoreSession) {
        const payload = JSON.stringify({
            host: currentHost,
            mount_path: _zvolRestoreSession.mount_path || "",
            zvol_dev: _zvolRestoreSession.zvol_dev || "",
        });
        navigator.sendBeacon("/api/restore/zvol/unmount", new Blob([payload], { type: "application/json" }));
    }
});

document.addEventListener("DOMContentLoaded", async () => {
    // Fetch CSRF token if not in sessionStorage (e.g. after page refresh)
    if (!_csrfToken) {
        try {
            const r = await fetch("/api/csrf-token");
            if (r.ok) {
                const data = await r.json();
                _csrfToken = data.csrf_token || "";
                sessionStorage.setItem("csrf_token", _csrfToken);
            }
        } catch (e) { /* will redirect to login if not authenticated */ }
    }

    // Language flag buttons: highlight the active language, switch on click
    const langBtns = { de: document.getElementById("lang-de"), en: document.getElementById("lang-en") };
    const updateLangButtons = () => {
        const cur = getLang();
        for (const [code, btn] of Object.entries(langBtns)) {
            if (!btn) continue;
            btn.classList.toggle("btn-primary", code === cur);
            btn.style.opacity = code === cur ? "1" : "0.55";
        }
    };
    updateLangButtons();
    updateSidebarLanguage();

    // A weak ADMIN_PASSWORD is the operator's call -- but it must be seen,
    // not buried in a container log. One banner, every session, until the
    // password changes.
    API.get("/api/system/notice").then((n) => {
        if (!n || !n.password_warning) return;
        const main = document.querySelector(".main-content");
        if (!main || document.getElementById("pw-notice")) return;
        main.insertBefore(h("div", { id: "pw-notice", className: "pw-notice" }, [
            h("strong", {}, t("pw_weak_title")),
            document.createTextNode(" " + t("pw_weak_text", n.min_password_length)),
        ]), main.firstChild);
    }).catch(() => {});

    loadHostSelector();

    document.getElementById("host-select").addEventListener("change", (e) => {
        currentHost = e.target.value || null;
        if (currentView !== "home" && currentView !== "hosts") renderView();
    });

    for (const [code, btn] of Object.entries(langBtns)) {
        if (!btn) continue;
        btn.addEventListener("click", () => {
            if (getLang() === code) return;
            setLang(code);
            updateLangButtons();
            updateSidebarLanguage();
            renderView(); // Re-render current view with new language
        });
    }

    document.querySelectorAll(".nav-item").forEach(el => {
        el.addEventListener("click", () => navigate(el.dataset.view));
    });

    document.getElementById("modal-overlay").addEventListener("click", (e) => {
        if (e.target === e.currentTarget) closeModal();
    });

    // Logout button
    document.getElementById("logout-btn").addEventListener("click", async () => {
        if (!confirm(t("logout_confirm"))) return;
        await API.post("/api/logout", {});
        window.location.href = "/login";
    });

    navigate("home");
});
