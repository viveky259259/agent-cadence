const state = {
  selectedTaskId: null,
  filterState: "",
  templates: [],
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return res.json();
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function severityBadge(sev) {
  const cls = sev === "critical" ? "badge-critical" : sev === "warn" ? "badge-warn" : sev === "ok" ? "badge-ok" : "badge-info";
  return el("span", { class: `badge ${cls}`, text: sev || "info" });
}

function stateBadge(st) {
  const cls =
    st === "waiting_for_acknowledgement" || st === "failed"
      ? "badge-critical"
      : st === "waiting_for_approval" || st === "snoozed"
        ? "badge-warn"
        : st === "done"
          ? "badge-ok"
          : "badge-info";
  return el("span", { class: `badge ${cls}`, text: st });
}

async function refreshAll() {
  try {
    const [attention, tasks, extensions, templates] = await Promise.all([
      api("/api/v1/attention"),
      api(`/api/v1/tasks${state.filterState ? `?state=${encodeURIComponent(state.filterState)}` : ""}`),
      api("/api/v1/extensions"),
      api("/api/v1/templates"),
    ]);
    state.templates = templates;
    renderAttention(attention);
    renderTimeline(tasks);
    renderExtensions(extensions);
    renderTemplateOptions(templates);
    if (state.selectedTaskId) {
      await loadTaskDetail(state.selectedTaskId);
    }
  } catch (err) {
    console.error("Refresh failed:", err);
  }
}

function renderAttention(attention) {
  const container = document.getElementById("attention-list");
  container.innerHTML = "";
  const total = (attention.incidents?.length || 0) + (attention.proposals?.length || 0);
  document.getElementById("attention-count").textContent = String(total);

  if (total === 0) {
    container.appendChild(el("p", { class: "muted", text: "Nothing requires attention right now." }));
    return;
  }

  for (const inc of attention.incidents || []) {
    const card = el("div", { class: "item", onClick: () => selectTask(inc.taskId) }, [
      el("div", { class: "row" }, [
        el("strong", { text: inc.taskTitle || inc.taskId }),
        severityBadge(inc.severity),
      ]),
      el("div", { class: "muted", text: `Unacknowledged incident · Stage ${inc.currentStage} · Repeats ${inc.repeatCount}` }),
      el("div", { class: "row-wrap", style: "margin-top:8px" }, [
        el("button", {
          class: "btn btn-primary btn-sm",
          text: "Acknowledge",
          onClick: async (e) => {
            e.stopPropagation();
            await api(`/api/v1/tasks/${encodeURIComponent(inc.taskId)}/ack`, {
              method: "POST",
              body: JSON.stringify({ actor: "ui-user" }),
            });
            await refreshAll();
          },
        }),
        el("button", {
          class: "btn btn-secondary btn-sm",
          text: "Snooze 15m",
          onClick: async (e) => {
            e.stopPropagation();
            await api(`/api/v1/tasks/${encodeURIComponent(inc.taskId)}/snooze`, {
              method: "POST",
              body: JSON.stringify({ minutes: 15, actor: "ui-user" }),
            });
            await refreshAll();
          },
        }),
      ]),
    ]);
    container.appendChild(card);
  }

  for (const prop of attention.proposals || []) {
    const card = el("div", { class: "item", onClick: () => selectTask(prop.taskId) }, [
      el("div", { class: "row" }, [
        el("strong", { text: prop.title }),
        el("span", { class: "badge badge-warn", text: "outside-effect approval" }),
      ]),
      el("div", { class: "muted", text: `${prop.actionId} — ${prop.reason}` }),
      el("pre", { text: JSON.stringify(prop.preview, null, 2) }),
      el("div", { class: "row-wrap", style: "margin-top:8px" }, [
        el("button", {
          class: "btn btn-primary btn-sm",
          text: "Approve & Execute",
          onClick: async (e) => {
            e.stopPropagation();
            await api(`/api/v1/proposals/${encodeURIComponent(prop.id)}/approve`, {
              method: "POST",
              body: JSON.stringify({ approver: "ui-user" }),
            });
            await refreshAll();
          },
        }),
        el("button", {
          class: "btn btn-danger btn-sm",
          text: "Reject",
          onClick: async (e) => {
            e.stopPropagation();
            await api(`/api/v1/proposals/${encodeURIComponent(prop.id)}/reject`, {
              method: "POST",
              body: JSON.stringify({ approver: "ui-user" }),
            });
            await refreshAll();
          },
        }),
      ]),
    ]);
    container.appendChild(card);
  }
}

function renderTimeline(tasks) {
  const container = document.getElementById("timeline-list");
  container.innerHTML = "";
  if (!tasks.length) {
    container.appendChild(el("p", { class: "muted", text: "No tasks match this filter." }));
    return;
  }
  for (const t of tasks) {
    const item = el(
      "div",
      {
        class: `item${state.selectedTaskId === t.id ? " selected" : ""}`,
        onClick: () => selectTask(t.id),
      },
      [
        el("div", { class: "row" }, [
          el("strong", { text: t.title }),
          stateBadge(t.state),
        ]),
        el("div", {
          class: "muted mono",
          text: `${t.id.slice(0, 8)} · ${(t.tags || []).join(", ") || "untagged"}${t.deadline ? " · due " + t.deadline.dueAt : ""}`,
        }),
      ]
    );
    container.appendChild(item);
  }
}

function renderExtensions(extensions) {
  const container = document.getElementById("extensions-list");
  container.innerHTML = "";
  document.getElementById("ext-count").textContent = String(extensions.length);
  if (!extensions.length) {
    container.appendChild(el("p", { class: "muted", text: "No extensions installed (core running standalone)." }));
    return;
  }
  for (const ext of extensions) {
    container.appendChild(
      el("div", { class: "item" }, [
        el("div", { class: "row" }, [
          el("strong", { text: `${ext.manifest.name} (${ext.manifest.version})` }),
          el("span", { class: "badge badge-neutral", text: ext.enabled ? "enabled" : "disabled" }),
        ]),
        el("div", { class: "muted mono", text: ext.id }),
      ])
    );
  }
}

function renderTemplateOptions(templates) {
  const sel = document.getElementById("nt-template");
  const prev = sel.value;
  sel.innerHTML = "";
  sel.appendChild(el("option", { value: "", text: "(None — custom task)" }));
  for (const tpl of templates) {
    sel.appendChild(el("option", { value: tpl.id, text: `${tpl.name} (${tpl.id})` }));
  }
  if (prev) sel.value = prev;
}

function renderPanelSection(section) {
  if (section.kind === "metric_strip") {
    return el(
      "div",
      { class: "metric-strip" },
      (section.metrics || []).map((m) =>
        el("div", { class: "metric-box" }, [
          el("div", { class: "metric-label", text: m.label }),
          el("div", { class: "metric-val", text: m.value }),
          m.severity ? severityBadge(m.severity) : null,
        ])
      )
    );
  }
  if (section.kind === "table") {
    const thead = el("thead", {}, [
      el("tr", {}, (section.columns || []).map((c) => el("th", { text: c.label }))),
    ]);
    const tbody = el(
      "tbody",
      {},
      (section.rows || []).map((r) =>
        el(
          "tr",
          {},
          (section.columns || []).map((c) => el("td", { text: String(r[c.key] ?? "") }))
        )
      )
    );
    return el("div", {}, [
      section.title ? el("h4", { text: section.title }) : null,
      el("table", {}, [thead, tbody]),
    ]);
  }
  if (section.kind === "timeline") {
    return el("div", { class: "stack" }, [
      section.title ? el("h4", { text: section.title }) : null,
      ...(section.items || []).map((it) =>
        el("div", { class: "item" }, [
          el("div", { class: "row" }, [
            el("strong", { text: it.title }),
            it.severity ? severityBadge(it.severity) : null,
          ]),
          el("div", { class: "muted mono", text: it.timestamp }),
          it.detail ? el("div", { class: "muted", text: it.detail }) : null,
        ])
      ),
    ]);
  }
  if (section.kind === "bar_chart") {
    const maxVal = Math.max(1, ...(section.bars || []).map((b) => Number(b.value) || 0));
    return el("div", { class: "stack" }, [
      section.title ? el("h4", { text: section.title }) : null,
      ...(section.bars || []).map((b) =>
        el("div", { class: "bar-row" }, [
          el("span", { text: b.label }),
          el("div", { class: "bar-track" }, [
            el("div", {
              class: "bar-fill",
              style: `width:${Math.round(((Number(b.value) || 0) / maxVal) * 100)}%`,
            }),
          ]),
          el("span", { class: "mono", text: `${b.value}${b.unit ? " " + b.unit : ""}` }),
        ])
      ),
    ]);
  }
  if (section.kind === "kv_list") {
    return el("div", { class: "stack" }, [
      section.title ? el("h4", { text: section.title }) : null,
      ...(section.items || []).map((kv) =>
        el("div", { class: "row" }, [
          el("span", { class: "muted", text: kv.key }),
          el("span", { class: "mono", text: kv.value }),
        ])
      ),
    ]);
  }
  if (section.kind === "callout") {
    return el("div", { class: "item" }, [
      el("div", { class: "row" }, [el("strong", { text: section.title }), severityBadge(section.severity)]),
      el("p", { class: "muted", text: section.body }),
    ]);
  }
  return el("pre", { text: JSON.stringify(section, null, 2) });
}

async function selectTask(taskId) {
  state.selectedTaskId = taskId;
  await loadTaskDetail(taskId);
  await refreshAll();
}

async function loadTaskDetail(taskId) {
  const empty = document.getElementById("task-detail-empty");
  const detail = document.getElementById("task-detail");
  const [taskData, logs, panels] = await Promise.all([
    api(`/api/v1/tasks/${encodeURIComponent(taskId)}`),
    api(`/api/v1/tasks/${encodeURIComponent(taskId)}/logs`),
    api(`/api/v1/tasks/${encodeURIComponent(taskId)}/panels`),
  ]);

  empty.classList.add("hidden");
  detail.classList.remove("hidden");
  detail.innerHTML = "";

  const task = taskData.task;
  detail.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "card-header" }, [
        el("div", {}, [
          el("h2", { text: task.title }),
          el("div", { class: "muted mono", text: `${task.id} · owner: ${task.owner}` }),
        ]),
        el("div", { class: "row-wrap" }, [
          stateBadge(task.state),
          el("button", {
            class: "btn btn-primary btn-sm",
            text: "Run Now",
            onClick: async () => {
              await api(`/api/v1/tasks/${encodeURIComponent(task.id)}/run-now`, { method: "POST" });
              await refreshAll();
            },
          }),
          el("button", {
            class: "btn btn-danger btn-sm",
            text: "Cancel",
            onClick: async () => {
              await api(`/api/v1/tasks/${encodeURIComponent(task.id)}/cancel`, { method: "POST" });
              await refreshAll();
            },
          }),
        ]),
      ]),
      el("div", { class: "muted", text: `Schedules: ${JSON.stringify(task.schedules)}` }),
    ])
  );

  for (const p of panels || []) {
    detail.appendChild(
      el("div", { class: "card" }, [
        el("div", { class: "card-header" }, [
          el("div", {}, [
            el("h3", { text: p.view.title }),
            p.view.subtitle ? el("div", { class: "muted", text: p.view.subtitle }) : null,
          ]),
          el("span", { class: "badge badge-neutral", text: p.panelId }),
        ]),
        el("div", { class: "stack" }, (p.view.sections || []).map(renderPanelSection)),
      ])
    );
  }

  detail.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "card-header" }, [
        el("h3", { text: `Context Bundle (v${taskData.bundle?.version ?? 0})` }),
      ]),
      el("pre", { text: JSON.stringify(taskData.bundle, null, 2) }),
    ])
  );

  detail.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "card-header" }, [
        el("h3", { text: `Run History (${(logs.runs || []).length})` }),
      ]),
      el(
        "div",
        { class: "stack" },
        (logs.runs || []).map((r) =>
          el("div", { class: "item" }, [
            el("div", { class: "row" }, [
              el("strong", { text: `${r.triggerReason} · ${r.status}` }),
              severityBadge(r.severity || "info"),
            ]),
            el("div", { class: "muted", text: r.summary || "" }),
          ])
        )
      ),
    ])
  );

  if ((logs.aiTranscripts || []).length > 0) {
    detail.appendChild(
      el("div", { class: "card" }, [
        el("div", { class: "card-header" }, [
          el("h3", { text: `AI Transcripts (${logs.aiTranscripts.length})` }),
        ]),
        el("pre", { text: JSON.stringify(logs.aiTranscripts, null, 2) }),
      ])
    );
  }
}

document.getElementById("state-filter").addEventListener("change", (e) => {
  state.filterState = e.target.value;
  refreshAll();
});

document.getElementById("btn-verify-audit").addEventListener("click", async () => {
  const res = await api("/api/v1/audit/verify");
  const badge = document.getElementById("audit-badge");
  badge.textContent = res.valid ? `Audit OK (${res.count} entries)` : `Audit BROKEN`;
  badge.className = `badge ${res.valid ? "badge-ok" : "badge-critical"}`;
});

const modal = document.getElementById("new-task-modal");
document.getElementById("btn-new-task").addEventListener("click", () => modal.showModal());
document.getElementById("nt-cancel").addEventListener("click", () => modal.close());
document.getElementById("new-task-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const templateId = document.getElementById("nt-template").value;
  const title = document.getElementById("nt-title").value.trim();
  const schedule = document.getElementById("nt-schedule").value.trim();
  const timezone = document.getElementById("nt-timezone").value.trim() || "UTC";
  const facts = JSON.parse(document.getElementById("nt-facts").value || "{}");

  if (templateId) {
    await api(`/api/v1/templates/${encodeURIComponent(templateId)}/instantiate`, {
      method: "POST",
      body: JSON.stringify({ title, params: facts, naturalSchedule: schedule || undefined, timezone }),
    });
  } else {
    await api("/api/v1/tasks", {
      method: "POST",
      body: JSON.stringify({ title, naturalSchedule: schedule || undefined, timezone, facts }),
    });
  }
  modal.close();
  await refreshAll();
});

function connectSse() {
  const es = new EventSource("/api/v1/events/stream");
  const dot = document.getElementById("live-dot");
  es.onopen = () => dot.classList.add("connected");
  es.onerror = () => dot.classList.remove("connected");
  es.onmessage = () => refreshAll();
}

connectSse();
refreshAll();
