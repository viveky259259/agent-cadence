// Full-Width 24h Orbital Pass Timeline, Flight Director Authorization & Pack Strip

const SVG_NS = "http://www.w3.org/2000/svg";
const TRACK_LEFT = 24;
const TRACK_RIGHT = 1096;
const TRACK_WIDTH = TRACK_RIGHT - TRACK_LEFT;
const INITIAL_EPOCH_MS = Date.parse("2026-12-08T13:45:00Z"); // 08:45:00 EST

async function computeSha256(text) {
  if (globalThis.crypto && globalThis.crypto.subtle) {
    const bytes = new TextEncoder().encode(text);
    const buf = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ("00000000" + (h >>> 0).toString(16)).slice(-8).repeat(8);
}

function getNyParts(epochMs) {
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
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
    formatted: `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} America/New_York`,
    shortTime: `${map.hour}:${map.minute}:${map.second}`,
  };
}

function timeToX(hour, minute) {
  const frac = ((hour % 24) + minute / 60) / 24;
  return TRACK_LEFT + frac * TRACK_WIDTH;
}

const ORBITS = {
  portal: {
    id: "portal",
    hour: 9,
    minute: 0,
    shortLabel: "09:00 Portal",
    windowLabel: "Pass window 09:00 EST",
    title: "Portal offer ephemeris",
    desc: "Reads offer tier and fee on each daily pass, compares against the prior snapshot, and drafts a response without transmitting outside commands.",
    cadence: "RRULE FREQ=DAILY (America/New_York)",
    catchUp: "run_once (coalesce on wake)",
    proposal: {
      action: "portal.submit_decision",
      summary: "snapshot.diff detected a +$140 fee regression. AI drafted a review request; Core held submission behind human approval.",
      payload: {
        action: "portal.submit_decision",
        round: 3,
        decision: "request_fee_review",
        feeDeltaUsd: 140,
      },
    },
  },
  bill: {
    id: "bill",
    hour: 11,
    minute: 30,
    shortLabel: "11:30 Invoice",
    windowLabel: "Pass window 11:30 EST",
    title: "Monthly cloud invoice",
    desc: "Watches maildir for incoming AcmeCloud invoices, schedules N-day advance reminders plus a due-day alarm, and holds mark-paid updates for approval.",
    cadence: "email.inbound_rule + due-date one_off",
    catchUp: "within_window (2h freshness window)",
    proposal: {
      action: "billing.mark_paid",
      summary: "AcmeCloud invoice ($299.00) reached its due-day pass. Ledger update held for human authorization.",
      payload: {
        action: "billing.mark_paid",
        vendor: "AcmeCloud",
        amountUsd: 299.0,
        dueDate: "2026-12-08",
      },
    },
  },
  deploy: {
    id: "deploy",
    hour: 14,
    minute: 0,
    shortLabel: "14:00 Deploy",
    windowLabel: "Pass window 14:00 EST",
    title: "Billing API deploy watch",
    desc: "Verifies HMAC-signed CI webhooks with a Keychain handle, summarizes failed logs in read-only mode, and stages reruns behind human approval.",
    cadence: "webhook.inbound (HMAC-SHA256 verified)",
    catchUp: "queue (maxQueued: 16, coalesce)",
    proposal: {
      action: "ops.rerun_pipeline",
      summary: "Pipeline #812 failed on Redis timeout. AI summarized logs; pipeline rerun held for human authorization.",
      payload: {
        action: "ops.rerun_pipeline",
        service: "billing-api",
        pipelineId: "p-812",
        reason: "Transient Redis connection timeout",
      },
    },
  },
};

const sim = {
  nowMs: INITIAL_EPOCH_MS,
  selectedId: "portal",
  status: "nominal", // nominal | hold | snooze | authorized
  signal: "Tracking nominal. Next pass cached in SQLite (2.01 ms idle sweep).",
  pending: null,
  audit: [],
};

function buildTrackSvg() {
  const ticksG = document.getElementById("track-ticks");
  const beaconsG = document.getElementById("track-beacons");

  for (let h = 0; h <= 24; h += 2) {
    const x = TRACK_LEFT + (h / 24) * TRACK_WIDTH;
    const isMajor = h % 6 === 0;
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", x.toFixed(1));
    line.setAttribute("y1", isMajor ? "60" : "64");
    line.setAttribute("x2", x.toFixed(1));
    line.setAttribute("y2", "74");
    line.setAttribute("stroke", isMajor ? "rgba(244, 247, 251, 0.36)" : "rgba(244, 247, 251, 0.14)");
    line.setAttribute("stroke-width", "1");
    ticksG.append(line);

    if (h % 4 === 0 && h < 24) {
      const label = document.createElementNS(SVG_NS, "text");
      label.setAttribute("x", x.toFixed(1));
      label.setAttribute("y", "106");
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("fill", "#67768E");
      label.setAttribute("font-size", "11");
      label.setAttribute("font-family", "JetBrains Mono, monospace");
      label.textContent = `${String(h).padStart(2, "0")}:00`;
      ticksG.append(label);
    }
  }

  for (const orb of Object.values(ORBITS)) {
    const x = timeToX(orb.hour, orb.minute);
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "beacon-clickable");
    g.setAttribute("data-beacon", orb.id);

    const ring = document.createElementNS(SVG_NS, "circle");
    ring.setAttribute("cx", x.toFixed(1));
    ring.setAttribute("cy", "68");
    ring.setAttribute("r", "11");
    ring.setAttribute("fill", "none");
    ring.setAttribute("stroke", "#89B4E8");
    ring.setAttribute("stroke-width", "1");
    ring.setAttribute("opacity", "0.35");
    ring.setAttribute("data-beacon-ring", orb.id);

    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", x.toFixed(1));
    dot.setAttribute("cy", "68");
    dot.setAttribute("r", "4.5");
    dot.setAttribute("fill", "#89B4E8");
    dot.setAttribute("data-beacon-dot", orb.id);

    const txt = document.createElementNS(SVG_NS, "text");
    txt.setAttribute("x", x.toFixed(1));
    txt.setAttribute("y", "44");
    txt.setAttribute("text-anchor", "middle");
    txt.setAttribute("fill", "#96A4BA");
    txt.setAttribute("font-size", "11");
    txt.setAttribute("font-family", "JetBrains Mono, monospace");
    txt.setAttribute("data-beacon-label", orb.id);
    txt.textContent = orb.shortLabel;

    g.append(ring, dot, txt);
    g.addEventListener("click", () => selectOrbit(orb.id));
    beaconsG.append(g);
  }
}

function updateTrackCursor() {
  const parts = getNyParts(sim.nowMs);
  const x = timeToX(parts.hour, parts.minute) - TRACK_LEFT;
  document.getElementById("track-cursor").style.transform = `translateX(${x.toFixed(1)}px)`;

  for (const orb of Object.values(ORBITS)) {
    const active = orb.id === sim.selectedId;
    const dot = document.querySelector(`[data-beacon-dot="${orb.id}"]`);
    const ring = document.querySelector(`[data-beacon-ring="${orb.id}"]`);
    const lbl = document.querySelector(`[data-beacon-label="${orb.id}"]`);
    if (dot) dot.setAttribute("fill", active ? "#E8B86D" : "#89B4E8");
    if (ring) {
      ring.setAttribute("stroke", active ? "#E8B86D" : "#89B4E8");
      ring.setAttribute("opacity", active ? "0.75" : "0.25");
    }
    if (lbl) lbl.setAttribute("fill", active ? "#F4F7FB" : "#67768E");
  }
}

async function appendAudit(action, detail) {
  const seq = sim.audit.length + 1;
  const prev = sim.audit.length > 0 ? sim.audit[0].hash : "000000000000";
  const digest = await computeSha256(`${seq}|${sim.nowMs}|${action}|${prev}`);
  sim.audit.unshift({
    seq,
    time: getNyParts(sim.nowMs).shortTime,
    action,
    detail,
    hash: digest.slice(0, 12),
  });
}

function renderSim() {
  const orb = ORBITS[sim.selectedId];
  const parts = getNyParts(sim.nowMs);

  document.getElementById("sim-clock").textContent = parts.formatted;
  updateTrackCursor();

  const dot = document.getElementById("sim-dot");
  const stateLabel = document.getElementById("sim-state-label");
  dot.className = "live-dot";
  stateLabel.className = "readout-state";

  if (sim.status === "hold") {
    dot.classList.add("is-hold");
    stateLabel.classList.add("is-hold");
    stateLabel.textContent = "Waiting for approval";
  } else if (sim.status === "snooze") {
    dot.classList.add("is-snooze");
    stateLabel.textContent = "Snoozed 10m";
  } else if (sim.status === "authorized") {
    stateLabel.classList.add("is-ok");
    stateLabel.textContent = "Approved and executed";
  } else {
    stateLabel.textContent = "In orbit";
  }

  for (const btn of document.querySelectorAll("[data-orbit]")) {
    btn.classList.toggle("is-active", btn.dataset.orbit === sim.selectedId);
  }

  document.getElementById("sim-window-label").textContent = orb.windowLabel;
  document.getElementById("sim-title").textContent = orb.title;
  document.getElementById("sim-desc").textContent = orb.desc;
  document.getElementById("sim-cadence").textContent = orb.cadence;
  document.getElementById("sim-catchup").textContent = orb.catchUp;
  document.getElementById("sim-signal").textContent = sim.signal;

  const strip = document.getElementById("approval-strip");
  if (sim.pending) {
    strip.hidden = false;
    document.getElementById("approval-action-name").textContent = sim.pending.action;
    document.getElementById("approval-summary").textContent = sim.pending.summary;
    document.getElementById("approval-payload").textContent = JSON.stringify(
      sim.pending.payload,
      null,
      2
    );
    document.getElementById("approval-sha").textContent = sim.pending.sha256;
  } else {
    strip.hidden = true;
  }

  const lines = document.getElementById("audit-lines");
  lines.replaceChildren();
  for (const entry of sim.audit.slice(0, 5)) {
    const li = document.createElement("li");
    const left = document.createElement("span");
    left.textContent = `#${entry.seq} ${entry.time} ${entry.action} (${entry.detail})`;
    const right = document.createElement("span");
    right.className = "audit-hash";
    right.textContent = entry.hash;
    li.append(left, right);
    lines.append(li);
  }

  const n = sim.audit.length;
  document.getElementById("audit-count").textContent =
    `Hash chain valid (${n} ${n === 1 ? "entry" : "entries"})`;
}

function selectOrbit(id) {
  if (!ORBITS[id]) return;
  sim.selectedId = id;
  sim.status = "nominal";
  sim.pending = null;
  sim.signal = `Tracking ${ORBITS[id].title}. Click "Advance to pass" to enter its window.`;
  renderSim();
}

async function advanceToPass() {
  const orb = ORBITS[sim.selectedId];
  const cur = getNyParts(sim.nowMs);
  const iso = `${cur.year}-${cur.month}-${cur.day}T${String(orb.hour).padStart(2, "0")}:${String(orb.minute).padStart(2, "0")}:00-05:00`;
  sim.nowMs = Date.parse(iso);
  sim.status = "hold";
  sim.signal = `Pass acquired at ${String(orb.hour).padStart(2, "0")}:${String(orb.minute).padStart(2, "0")} EST. Read-only check completed; outside action held for your approval.`;

  const sha256 = await computeSha256(JSON.stringify(orb.proposal.payload));
  sim.pending = { ...orb.proposal, sha256 };

  await appendAudit("ephemeris.pass_due", `${orb.id} acquired`);
  await appendAudit("proposal.held", `${orb.proposal.action} locked`);
  renderSim();
}

async function simulateSleep8h() {
  sim.nowMs += 8 * 3_600_000;
  sim.selectedId = "portal";
  const orb = ORBITS.portal;
  sim.status = "hold";
  sim.signal =
    "Mac woke after an 8-hour sleep eclipse. Missed passes coalesced via run_once and outside action held for approval.";

  const sha256 = await computeSha256(JSON.stringify(orb.proposal.payload));
  sim.pending = { ...orb.proposal, sha256 };

  await appendAudit("schedule.sleep_catchup", "8h eclipse coalesced via run_once");
  await appendAudit("proposal.held", `${orb.proposal.action} locked`);
  renderSim();
}

async function snooze10m() {
  sim.nowMs += 10 * 60_000;
  sim.status = "snooze";
  sim.pending = null;
  sim.signal = "Snoozed 10 minutes. Queued runs stay parked until the snooze window clears.";
  await appendAudit("task.snoozed", `${sim.selectedId} +10m`);
  renderSim();
}

async function decideUplink(approved) {
  if (!sim.pending) return;
  const action = sim.pending.action;
  sim.pending = null;
  if (approved) {
    sim.status = "authorized";
    sim.signal = `Authorized ${action}. Input SHA-256 matched and consumed atomically in SQLite.`;
    await appendAudit("approval.granted", `${action} executed`);
  } else {
    sim.status = "nominal";
    sim.signal = `Aborted ${action}. Outside effect was never dispatched to the worker.`;
    await appendAudit("approval.rejected", `${action} aborted`);
  }
  renderSim();
}

async function resetSim() {
  sim.nowMs = INITIAL_EPOCH_MS;
  sim.selectedId = "portal";
  sim.status = "nominal";
  sim.pending = null;
  sim.audit = [];
  sim.signal = "Tracking nominal. Next pass cached in SQLite (2.01 ms idle sweep).";
  await appendAudit("daemon.started", "exclusive lock acquired, 3 passes armed");
  renderSim();
}

for (const btn of document.querySelectorAll("[data-orbit]")) {
  btn.addEventListener("click", () => selectOrbit(btn.dataset.orbit));
}
document.getElementById("btn-advance-pass").addEventListener("click", () => void advanceToPass());
document.getElementById("btn-sleep-8h").addEventListener("click", () => void simulateSleep8h());
document.getElementById("btn-snooze-10m").addEventListener("click", () => void snooze10m());
document.getElementById("btn-reset-sim").addEventListener("click", () => void resetSim());
document.getElementById("btn-authorize").addEventListener("click", () => void decideUplink(true));
document.getElementById("btn-abort").addEventListener("click", () => void decideUplink(false));

// --- Reference Packs Strip ---
const PACKS = {
  "portal-rounds": {
    title: "Portal revision rounds",
    path: "extensions/packs/portal-rounds",
    desc: "Runs after each revision window, reads offer tier and fee via browser-reader, detects regressions with snapshot-diff, drafts next moves in read-only AI mode, schedules a window-close countdown, and gates submission behind human approval.",
    caps: "network: portal host only, outsideEffects: true, events: result.critical",
    gate: "portal.submit_decision (human approval required)",
    exts: ["browser-reader", "snapshot-diff", "macos-notifier", "alarm-notifier"],
  },
  "bill-renewal": {
    title: "Bill and renewal due",
    path: "extensions/packs/bill-renewal",
    desc: "Extracts vendor, amount, and due date from incoming maildir files or watched folders, schedules N-day reminders plus a due-day alarm, and holds ledger mark-paid mutations behind approval.",
    caps: "filesystem.read: maildir, filesystem.write: ledger, outsideEffects: true",
    gate: "billing.mark_paid (human approval required)",
    exts: ["email-trigger", "file-watch", "macos-notifier", "alarm-notifier"],
  },
  "deploy-watch": {
    title: "Deploy watch",
    path: "extensions/packs/deploy-watch",
    desc: "Verifies signed CI webhooks via a Keychain secret handle, summarizes failure logs without write access, escalates unacknowledged incidents, and holds pipeline reruns behind approval.",
    caps: "network: CI host, secrets: ci_hmac (handle only), outsideEffects: true",
    gate: "ops.rerun_pipeline (human approval required)",
    exts: ["webhook", "macos-notifier", "alarm-notifier"],
  },
  "release-notes": {
    title: "Release notes watch (zero code)",
    path: "extensions/packs/release-notes-watch",
    desc: "Pure declarative manifest.json assembled from existing common extensions with zero custom TypeScript and zero worker subprocesses.",
    caps: "entrypoint: none, aiModel: claude-sonnet-5-5, outsideEffects: false",
    gate: "None (read-only diff and desktop notification)",
    exts: ["browser-reader", "snapshot-diff", "macos-notifier"],
  },
};

function selectPack(key) {
  const p = PACKS[key];
  if (!p) return;
  for (const tab of document.querySelectorAll("[data-pack]")) {
    const active = tab.dataset.pack === key;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  document.getElementById("pack-title").textContent = p.title;
  document.getElementById("pack-path").textContent = p.path;
  document.getElementById("pack-desc").textContent = p.desc;
  document.getElementById("pack-caps").textContent = p.caps;
  document.getElementById("pack-gate").textContent = p.gate;

  for (const li of document.querySelectorAll("#common-ext-list li")) {
    li.classList.toggle("is-used", p.exts.includes(li.dataset.ext));
  }
}

for (const tab of document.querySelectorAll("[data-pack]")) {
  tab.addEventListener("click", () => selectPack(tab.dataset.pack));
}

// --- Setup Tabs ---
const setupTabs = Array.from(document.querySelectorAll(".setup-tabs [role='tab']"));
const setupPanels = Array.from(document.querySelectorAll(".setup-panel"));

function activateSetupTab(tab) {
  const targetId = tab.getAttribute("aria-controls");
  for (const t of setupTabs) {
    const active = t === tab;
    t.classList.toggle("is-active", active);
    t.setAttribute("aria-selected", String(active));
    t.tabIndex = active ? 0 : -1;
  }
  for (const panel of setupPanels) {
    const active = panel.id === targetId;
    panel.classList.toggle("is-active", active);
    panel.hidden = !active;
  }
}

for (let i = 0; i < setupTabs.length; i++) {
  setupTabs[i].addEventListener("click", () => activateSetupTab(setupTabs[i]));
  setupTabs[i].addEventListener("keydown", (e) => {
    let next = i;
    if (e.key === "ArrowRight") next = (i + 1) % setupTabs.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + setupTabs.length) % setupTabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = setupTabs.length - 1;
    else return;
    e.preventDefault();
    setupTabs[next].focus();
    activateSetupTab(setupTabs[next]);
  });
}

// --- Copy Helpers ---
async function copyText(btn, text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const def = btn.dataset.labelDefault || "Copy";
  const done = btn.dataset.labelCopied || "Copied";
  btn.textContent = done;
  setTimeout(() => {
    btn.textContent = def;
  }, 1800);
}

for (const btn of document.querySelectorAll(".copy-btn")) {
  btn.addEventListener("click", () => {
    let text = "";
    if (btn.dataset.copyTarget) {
      const el = document.querySelector(btn.dataset.copyTarget);
      text = el ? el.textContent || "" : "";
    } else if (btn.id === "copy-active-snippet") {
      const el = document.querySelector(".setup-panel.is-active pre code");
      text = el ? el.textContent || "" : "";
    }
    void copyText(btn, text.trim());
  });
}

// Init
buildTrackSvg();
selectPack("portal-rounds");
void resetSim();
