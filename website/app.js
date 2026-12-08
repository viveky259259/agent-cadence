// Interactive Live Cadence Bench, Architecture Explorer, Tabs, and Clipboard Helpers

const INITIAL_EPOCH_MS = Date.parse("2026-12-08T14:00:00Z"); // 09:00:00 EST (America/New_York)

async function shortSha256(text) {
  if (globalThis.crypto && globalThis.crypto.subtle) {
    const bytes = new TextEncoder().encode(text);
    const buf = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // Deterministic non-crypto fallback only for constrained preview origins
  let h1 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h1 ^= text.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  return ("00000000" + (h1 >>> 0).toString(16)).slice(-8).repeat(8);
}

function formatNyClock(epochMs) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} America/New_York`;
}

// --- Live Cadence Bench State ---
const benchState = {
  nowMs: INITIAL_EPOCH_MS,
  tasks: [],
  pendingProposal: null,
  auditLog: [],
  lastHighlightedId: null,
  statusCaption: "Daemon online, 3 scheduled tasks armed",
};

function createInitialTasks() {
  return [
    {
      id: "portal-check",
      name: "Portal offer check",
      scheduleMeta: "RRULE FREQ=DAILY, America/New_York, catch-up run_once",
      statusText: "Scheduled",
      statusTone: "scheduled",
      detail: "Next evaluation due at 09:00:00 tomorrow (next_due_at_ms cached)",
      runs: 0,
    },
    {
      id: "bill-due",
      name: "Monthly cloud invoice",
      scheduleMeta: "email.inbound_rule trigger, catch-up within_window (2h)",
      statusText: "Scheduled",
      statusTone: "scheduled",
      detail: "Waiting for maildir message or due-date countdown reminder",
      runs: 0,
    },
    {
      id: "deploy-watch",
      name: "Billing API deploy watch",
      scheduleMeta: "webhook.inbound (HMAC-SHA256 verified via Keychain handle)",
      statusText: "Armed",
      statusTone: "scheduled",
      detail: "Watching pipeline events with read-only log summarization",
      runs: 0,
    },
  ];
}

async function appendAudit(action, taskId, summary) {
  const seq = benchState.auditLog.length + 1;
  const prevHash =
    benchState.auditLog.length > 0
      ? benchState.auditLog[benchState.auditLog.length - 1].hash
      : "000000000000";
  const digest = await shortSha256(`${seq}|${benchState.nowMs}|${action}|${prevHash}`);
  benchState.auditLog.unshift({
    seq,
    timeLabel: formatNyClock(benchState.nowMs).slice(11, 19),
    action,
    taskId,
    summary,
    hash: digest.slice(0, 12),
    prevHash: prevHash.slice(0, 12),
  });
}

function renderBench() {
  const clockEl = document.getElementById("bench-clock-readout");
  const captionEl = document.getElementById("bench-state-caption");
  const dotEl = document.getElementById("bench-status-dot");
  const taskListEl = document.getElementById("bench-task-list");
  const gateEl = document.getElementById("approval-gate");
  const auditListEl = document.getElementById("bench-audit-list");
  const auditCountEl = document.getElementById("audit-chain-status");

  clockEl.textContent = formatNyClock(benchState.nowMs);
  captionEl.textContent = benchState.statusCaption;
  dotEl.classList.toggle("is-amber", Boolean(benchState.pendingProposal));

  taskListEl.replaceChildren();
  for (const task of benchState.tasks) {
    const row = document.createElement("div");
    row.className = "bench-task-row";
    if (benchState.lastHighlightedId === task.id) {
      row.classList.add("is-highlighted");
    }

    const left = document.createElement("div");
    const title = document.createElement("div");
    title.className = "bench-task-name";
    title.textContent = task.name;
    const meta = document.createElement("div");
    meta.className = "bench-task-meta";
    meta.textContent = task.scheduleMeta;
    const detail = document.createElement("div");
    detail.className = "bench-task-detail";
    detail.textContent = task.detail;

    left.append(title, meta, detail);

    const badge = document.createElement("span");
    badge.className = `status-badge status-${task.statusTone}`;
    badge.textContent = task.statusText;

    row.append(left, badge);
    taskListEl.append(row);
  }

  if (benchState.pendingProposal) {
    gateEl.hidden = false;
    document.getElementById("approval-title").textContent = benchState.pendingProposal.title;
    document.getElementById("approval-summary").textContent = benchState.pendingProposal.summary;
    document.getElementById("approval-payload-code").textContent = JSON.stringify(
      benchState.pendingProposal.input,
      null,
      2
    );
    document.getElementById("approval-sha256").textContent = benchState.pendingProposal.inputSha256;
  } else {
    gateEl.hidden = true;
  }

  auditListEl.replaceChildren();
  for (const entry of benchState.auditLog) {
    const li = document.createElement("li");
    li.className = "audit-entry";
    const left = document.createElement("span");
    left.className = "audit-entry-main";
    left.textContent = `#${entry.seq} ${entry.timeLabel} ${entry.action} (${entry.summary})`;
    const right = document.createElement("span");
    right.className = "audit-entry-hash";
    right.textContent = `sha256:${entry.hash}`;
    li.append(left, right);
    auditListEl.append(li);
  }

  const n = benchState.auditLog.length;
  auditCountEl.textContent = `Hash chain intact (${n} ${n === 1 ? "entry" : "entries"})`;
}

async function resetBench() {
  benchState.nowMs = INITIAL_EPOCH_MS;
  benchState.tasks = createInitialTasks();
  benchState.pendingProposal = null;
  benchState.auditLog = [];
  benchState.lastHighlightedId = null;
  benchState.statusCaption = "Daemon online, 3 scheduled tasks armed";
  await appendAudit("daemon.started", "core", "lock acquired, 0 pending proposals");
  renderBench();
}

async function advanceOneMinute() {
  benchState.nowMs += 60_000;
  benchState.lastHighlightedId = null;
  benchState.statusCaption = "Idle tick completed in 2.01 ms via next_due_at_ms fast path";
  await appendAudit("schedule.idle_tick", "core", "0 due occurrences across 3 tasks");
  renderBench();
}

async function simulateSleep48h() {
  benchState.nowMs += 48 * 3_600_000;
  const portal = benchState.tasks.find((t) => t.id === "portal-check");
  const bill = benchState.tasks.find((t) => t.id === "bill-due");

  portal.runs += 1;
  portal.statusText = "Waiting for approval";
  portal.statusTone = "amber";
  portal.detail =
    "2 missed runs coalesced via run_once; snapshot.diff flagged tier regression (+$140 fee delta)";

  bill.statusText = "Expired window skipped";
  bill.statusTone = "scheduled";
  bill.detail = "Caught up after 48h sleep: stale reminder outside 2h maxAgeMs window";

  benchState.lastHighlightedId = "portal-check";
  benchState.statusCaption = "Caught up 48h sleep gap; 1 critical regression held for human approval";

  const input = {
    action: "portal.submit_decision",
    round: 3,
    decision: "request_fee_review",
    feeDeltaUsd: 140,
  };
  const sha = await shortSha256(JSON.stringify(input));
  benchState.pendingProposal = {
    taskId: "portal-check",
    title: "portal.submit_decision (hasOutsideEffects: true)",
    summary:
      "snapshot.diff detected a fee regression after sleep recovery. AI run proposed a response, and Core staged it behind human approval.",
    input,
    inputSha256: sha,
  };

  await appendAudit("schedule.catchup_run_once", "portal-check", "coalesced 2 missed occurrences");
  await appendAudit("proposal.created", "portal-check", "portal.submit_decision held for human approval");
  renderBench();
}

async function sendFailedCiWebhook() {
  benchState.nowMs += 5_000;
  const deploy = benchState.tasks.find((t) => t.id === "deploy-watch");
  deploy.runs += 1;
  deploy.statusText = "Waiting for approval";
  deploy.statusTone = "crimson";
  deploy.detail = "Pipeline #812 failed (Redis timeout); AI run summarized logs and staged rerun";

  benchState.lastHighlightedId = "deploy-watch";
  benchState.statusCaption = "Verified HMAC webhook, ran read-only AI summary, awaiting human decision";

  const input = {
    action: "ops.rerun_pipeline",
    service: "billing-api",
    pipelineId: "p-812",
    reason: "Transient Redis connection timeout",
  };
  const sha = await shortSha256(JSON.stringify(input));
  benchState.pendingProposal = {
    taskId: "deploy-watch",
    title: "ops.rerun_pipeline (hasOutsideEffects: true)",
    summary:
      "HMAC signature verified via Keychain secret handle. Core AI summarized logs in read-only mode and staged pipeline rerun.",
    input,
    inputSha256: sha,
  };

  await appendAudit("webhook.verified", "deploy-watch", "HMAC-SHA256 valid for billing-api");
  await appendAudit("proposal.created", "deploy-watch", "ops.rerun_pipeline held for human approval");
  renderBench();
}

async function decideProposal(approved) {
  if (!benchState.pendingProposal) return;
  const { taskId, input } = benchState.pendingProposal;
  const task = benchState.tasks.find((t) => t.id === taskId);

  if (approved) {
    task.statusText = "Approved and executed";
    task.statusTone = "emerald";
    task.detail = `Human approval recorded (${input.action}); consumed_at_ms locked against input SHA-256`;
    benchState.statusCaption = `Approved ${input.action}; outside effect executed with hash verification`;
    await appendAudit("approval.granted", taskId, `${input.action} executed after input hash match`);
  } else {
    task.statusText = "Rejected by human";
    task.statusTone = "scheduled";
    task.detail = `Proposal rejected before worker dispatch (${input.action} blocked)`;
    benchState.statusCaption = `Rejected ${input.action}; outside effect never dispatched`;
    await appendAudit("approval.rejected", taskId, `${input.action} declined`);
  }

  benchState.lastHighlightedId = taskId;
  benchState.pendingProposal = null;
  renderBench();
}

document.getElementById("btn-advance-min").addEventListener("click", () => void advanceOneMinute());
document.getElementById("btn-sleep-48h").addEventListener("click", () => void simulateSleep48h());
document.getElementById("btn-ci-webhook").addEventListener("click", () => void sendFailedCiWebhook());
document.getElementById("btn-reset-bench").addEventListener("click", () => void resetBench());
document.getElementById("btn-approve-proposal").addEventListener("click", () => void decideProposal(true));
document.getElementById("btn-reject-proposal").addEventListener("click", () => void decideProposal(false));

// --- Architecture Boundary Explorer ---
const PACK_DATA = {
  "portal-rounds": {
    title: "Portal revision rounds",
    id: "extensions/packs/portal-rounds",
    kind: "Code pack (browser context, regression comparator, approval action)",
    description:
      "Runs after each revision window, reads offer tier and fee via browser-reader, detects regressions with snapshot-diff, asks Claude Opus 5.5 for strategy in read-only mode, creates a window-close countdown follow-up task, and gates decision submission behind approval.",
    capabilities: [
      "network: allowed portal host only",
      "outsideEffects: true",
      "events: result.critical",
    ],
    outsideEffect: "portal.submit_decision (requires logged human approval)",
    commonExts: ["browser-reader", "snapshot-diff", "macos-notifier", "alarm-notifier"],
  },
  "bill-renewal": {
    title: "Bill and renewal due",
    id: "extensions/packs/bill-renewal",
    kind: "Code pack (inbound triggers, date comparator, mark-paid approval)",
    description:
      "Extracts vendor, amount, and due date from incoming maildir files or watched folders, dynamically schedules an N-days-before reminder and due-day alarm, renders a spend summary panel, and holds mark-paid mutations for approval.",
    capabilities: [
      "filesystem.read: maildir / invoice folder",
      "filesystem.write: configured ledger file",
      "outsideEffects: true",
    ],
    outsideEffect: "billing.mark_paid (requires logged human approval)",
    commonExts: ["email-trigger", "file-watch", "macos-notifier", "alarm-notifier"],
  },
  "deploy-watch": {
    title: "Deploy watch",
    id: "extensions/packs/deploy-watch",
    kind: "Code pack (HMAC webhook trigger, log triage, multi-stage escalation)",
    description:
      "Verifies inbound webhook signatures using Keychain-backed secret handles, summarizes CI failure logs with core.ai_run, stages pipeline reruns as approval proposals, and escalates unacknowledged incidents across notification stages.",
    capabilities: [
      "network: configured CI host",
      "secrets: ci_hmac (handle only)",
      "outsideEffects: true",
    ],
    outsideEffect: "ops.rerun_pipeline (requires logged human approval)",
    commonExts: ["webhook", "macos-notifier", "alarm-notifier"],
  },
  "release-notes": {
    title: "Release notes watch (zero code)",
    id: "extensions/packs/release-notes-watch",
    kind: "Template-only pack (manifest.json only, 0 worker processes spawned)",
    description:
      "Pure declarative JSON template proving new use cases can be assembled from existing common extensions without writing TypeScript or spawning any custom extension worker.",
    capabilities: [
      "entrypoint: none (template-only)",
      "aiModel: claude-sonnet-5-5",
      "outsideEffects: false",
    ],
    outsideEffect: "None (read-only page diff and desktop notification)",
    commonExts: ["browser-reader", "snapshot-diff", "macos-notifier"],
  },
};

function selectPack(packKey) {
  const data = PACK_DATA[packKey];
  if (!data) return;

  for (const btn of document.querySelectorAll(".pack-tab")) {
    const active = btn.dataset.pack === packKey;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  }

  document.getElementById("pack-kind-label").textContent = data.kind;
  document.getElementById("pack-title").textContent = data.title;
  document.getElementById("pack-id").textContent = data.id;
  document.getElementById("pack-description").textContent = data.description;
  document.getElementById("pack-outside-effect").textContent = data.outsideEffect;

  const capGroup = document.getElementById("pack-capabilities");
  capGroup.replaceChildren();
  for (const cap of data.capabilities) {
    const chip = document.createElement("span");
    chip.className = "cap-chip";
    chip.textContent = cap;
    capGroup.append(chip);
  }

  for (const card of document.querySelectorAll(".common-ext")) {
    card.classList.toggle("is-used", data.commonExts.includes(card.dataset.ext));
  }
}

for (const btn of document.querySelectorAll(".pack-tab")) {
  btn.addEventListener("click", () => selectPack(btn.dataset.pack));
}

// --- Accessible Code Switcher Tabs ---
const codeTabs = Array.from(document.querySelectorAll(".code-tab"));
const codePanels = Array.from(document.querySelectorAll(".code-panel"));

function activateCodeTab(tab) {
  const targetId = tab.getAttribute("aria-controls");
  for (const t of codeTabs) {
    const active = t === tab;
    t.classList.toggle("is-active", active);
    t.setAttribute("aria-selected", String(active));
    t.tabIndex = active ? 0 : -1;
  }
  for (const panel of codePanels) {
    const active = panel.id === targetId;
    panel.classList.toggle("is-active", active);
    panel.hidden = !active;
  }
}

for (let i = 0; i < codeTabs.length; i++) {
  codeTabs[i].addEventListener("click", () => activateCodeTab(codeTabs[i]));
  codeTabs[i].addEventListener("keydown", (e) => {
    let nextIdx = i;
    if (e.key === "ArrowRight") nextIdx = (i + 1) % codeTabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (i - 1 + codeTabs.length) % codeTabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = codeTabs.length - 1;
    else return;

    e.preventDefault();
    codeTabs[nextIdx].focus();
    activateCodeTab(codeTabs[nextIdx]);
  });
}

// --- Copy Buttons ---
async function copyTextWithFeedback(button, text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fallback for non-HTTPS preview contexts
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const defaultLabel = button.dataset.labelDefault || "Copy";
  const copiedLabel = button.dataset.labelCopied || "Copied";
  button.textContent = copiedLabel;
  setTimeout(() => {
    button.textContent = defaultLabel;
  }, 1800);
}

for (const btn of document.querySelectorAll(".copy-btn")) {
  btn.addEventListener("click", () => {
    let text = "";
    if (btn.dataset.copyTarget) {
      const target = document.querySelector(btn.dataset.copyTarget);
      text = target ? target.textContent || "" : "";
    } else if (btn.id === "copy-active-snippet") {
      const activePanel = document.querySelector(".code-panel.is-active pre code");
      text = activePanel ? activePanel.textContent || "" : "";
    }
    void copyTextWithFeedback(btn, text.trim());
  });
}

// Initialize Interactive Widgets
selectPack("portal-rounds");
void resetBench();
