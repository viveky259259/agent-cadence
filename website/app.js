// Interactive Orbital Ephemeris Dial, Flight Director Hold & Telemetry Log

const SVG_NS = "http://www.w3.org/2000/svg";
const INITIAL_EPOCH_MS = Date.parse("2026-12-08T13:45:00Z"); // 08:45:00 EST (America/New_York)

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

const ORBITS = {
  portal: {
    id: "portal",
    radius: 56,
    color: "#F0B429",
    hour: 9,
    minute: 0,
    windowLabel: "Pass window 09:00 EST",
    title: "Portal offer ephemeris",
    desc: "Reads offer tier and fee on each daily pass, compares against the prior snapshot, and drafts a response without transmitting outside commands.",
    cadence: "RRULE FREQ=DAILY (America/New_York)",
    blackout: "run_once (coalesce on AOS)",
    proposal: {
      action: "portal.submit_decision",
      summary: "snapshot.diff detected a +$140 fee regression on pass acquisition. Command staged in Flight Director Hold.",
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
    radius: 84,
    color: "#60A5FA",
    hour: 11,
    minute: 30,
    windowLabel: "Pass window 11:30 EST",
    title: "Cloud invoice orbital pass",
    desc: "Watches maildir for incoming AcmeCloud invoices, arms N-day countdown beacons, and locks ledger mark-paid mutations behind Flight Director Hold.",
    cadence: "email.inbound_rule + due-date one_off",
    blackout: "within_window (2h freshness window)",
    proposal: {
      action: "billing.mark_paid",
      summary: "Invoice for $299.00 reached due-day pass. Ledger mutation paused for human command authorization.",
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
    radius: 112,
    color: "#34D399",
    hour: 14,
    minute: 0,
    windowLabel: "Pass window 14:00 EST",
    title: "Billing API deploy watch",
    desc: "Verifies HMAC-signed CI webhooks via Keychain handle, summarizes failed logs in read-only mode, and stages reruns behind human approval.",
    cadence: "webhook.inbound (HMAC-SHA256 verified)",
    blackout: "queue (maxQueued: 16, coalesce)",
    proposal: {
      action: "ops.rerun_pipeline",
      summary: "Pipeline #812 failed on Redis timeout. AI read-only summary complete; rerun command held for human authorization.",
      payload: {
        action: "ops.rerun_pipeline",
        service: "billing-api",
        pipelineId: "p-812",
        reason: "Transient Redis connection timeout",
      },
    },
  },
};

const missionState = {
  nowMs: INITIAL_EPOCH_MS,
  selectedOrbitId: "portal",
  status: "nominal", // nominal | hold | snooze | authorized
  signalLine: "Tracking nominal. Next pass cached in SQLite (2.01 ms idle evaluation).",
  pendingCommand: null,
  logEntries: [],
};

function hourToDeg24(hour, minute) {
  return ((hour % 24) + minute / 60) * 15;
}

function buildEphemerisSvg() {
  const eclipseGroup = document.getElementById("eclipse-sector");
  const reticleGroup = document.getElementById("orbit-reticle");
  const satGroup = document.getElementById("orbit-satellites");

  // Shaded Eclipse / Mac Sleep Shadow Sector: 22:00 (330deg) to 06:00 (90deg)
  const rShadow = 124;
  const startRad = (330 * Math.PI) / 180;
  const endRad = (90 * Math.PI) / 180;
  const x1 = 140 + rShadow * Math.sin(startRad);
  const y1 = 140 - rShadow * Math.cos(startRad);
  const x2 = 140 + rShadow * Math.sin(endRad);
  const y2 = 140 - rShadow * Math.cos(endRad);

  const sector = document.createElementNS(SVG_NS, "path");
  sector.setAttribute(
    "d",
    `M 140 140 L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rShadow} ${rShadow} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`
  );
  sector.setAttribute("fill", "rgba(38, 58, 94, 0.28)");
  eclipseGroup.append(sector);

  const eclipseLabel = document.createElementNS(SVG_NS, "text");
  eclipseLabel.setAttribute("x", "184");
  eclipseLabel.setAttribute("y", "66");
  eclipseLabel.setAttribute("text-anchor", "middle");
  eclipseLabel.setAttribute("fill", "#7F94B8");
  eclipseLabel.setAttribute("font-size", "8.5");
  eclipseLabel.setAttribute("font-family", "JetBrains Mono, monospace");
  eclipseLabel.textContent = "SLEEP ARC";
  eclipseGroup.append(eclipseLabel);

  // 24-hour polar degree ticks
  for (let h = 0; h < 24; h++) {
    const rad = (h * 15 * Math.PI) / 180;
    const isMajor = h % 6 === 0;
    const rOut = 126;
    const rIn = isMajor ? 117 : 121;
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", (140 + rIn * Math.sin(rad)).toFixed(1));
    line.setAttribute("y1", (140 - rIn * Math.cos(rad)).toFixed(1));
    line.setAttribute("x2", (140 + rOut * Math.sin(rad)).toFixed(1));
    line.setAttribute("y2", (140 - rOut * Math.cos(rad)).toFixed(1));
    line.setAttribute("stroke", isMajor ? "#60A5FA" : "#263A5E");
    line.setAttribute("stroke-width", isMajor ? "1.6" : "1");
    reticleGroup.append(line);
  }

  // Concentric orbital rings & clickable satellite nodes
  for (const orb of Object.values(ORBITS)) {
    const ring = document.createElementNS(SVG_NS, "circle");
    ring.setAttribute("cx", "140");
    ring.setAttribute("cy", "140");
    ring.setAttribute("r", String(orb.radius));
    ring.setAttribute("fill", "none");
    ring.setAttribute("stroke", "#263A5E");
    ring.setAttribute("stroke-width", "1.2");
    ring.setAttribute("stroke-dasharray", "3 3");
    ring.setAttribute("data-ring", orb.id);
    reticleGroup.append(ring);

    // Target pass marker on the ring
    const targetDeg = hourToDeg24(orb.hour, orb.minute);
    const tRad = (targetDeg * Math.PI) / 180;
    const tx = 140 + orb.radius * Math.sin(tRad);
    const ty = 140 - orb.radius * Math.cos(tRad);

    const marker = document.createElementNS(SVG_NS, "circle");
    marker.setAttribute("cx", tx.toFixed(1));
    marker.setAttribute("cy", ty.toFixed(1));
    marker.setAttribute("r", "3.2");
    marker.setAttribute("fill", "none");
    marker.setAttribute("stroke", orb.color);
    marker.setAttribute("stroke-width", "1.2");
    marker.setAttribute("opacity", "0.75");
    reticleGroup.append(marker);

    // Moving satellite beacon group rotated around (140, 140)
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "sat-orbit-group sat-clickable");
    g.setAttribute("data-sat-group", orb.id);

    const halo = document.createElementNS(SVG_NS, "circle");
    halo.setAttribute("cx", "140");
    halo.setAttribute("cy", String(140 - orb.radius));
    halo.setAttribute("r", "10");
    halo.setAttribute("fill", orb.color);
    halo.setAttribute("opacity", "0.18");
    halo.setAttribute("data-sat-halo", orb.id);

    const node = document.createElementNS(SVG_NS, "circle");
    node.setAttribute("cx", "140");
    node.setAttribute("cy", String(140 - orb.radius));
    node.setAttribute("r", "5.5");
    node.setAttribute("fill", orb.color);
    node.setAttribute("stroke", "#0B1324");
    node.setAttribute("stroke-width", "1.5");

    g.append(halo, node);
    g.addEventListener("click", () => selectOrbit(orb.id));
    satGroup.append(g);
  }
}

function updateEphemerisGeometry() {
  const parts = getNyParts(missionState.nowMs);
  const sweepDeg = hourToDeg24(parts.hour, parts.minute);
  document.getElementById("mission-sweep").style.transform = `rotate(${sweepDeg}deg)`;

  for (const orb of Object.values(ORBITS)) {
    const g = document.querySelector(`[data-sat-group="${orb.id}"]`);
    const ring = document.querySelector(`[data-ring="${orb.id}"]`);
    const halo = document.querySelector(`[data-sat-halo="${orb.id}"]`);
    const active = orb.id === missionState.selectedOrbitId;

    // Position satellites dynamically relative to mission sweep + orbital phase
    const targetDeg = hourToDeg24(orb.hour, orb.minute);
    const satDeg = active && missionState.status === "hold" ? targetDeg : (sweepDeg + orb.radius * 0.4) % 360;
    if (g) g.style.transform = `rotate(${satDeg}deg)`;
    if (ring) {
      ring.setAttribute("stroke", active ? orb.color : "#263A5E");
      ring.setAttribute("stroke-width", active ? "1.6" : "1.1");
    }
    if (halo) {
      halo.setAttribute("opacity", active ? "0.35" : "0.12");
    }
  }
}

async function appendLog(action, detail) {
  const seq = missionState.logEntries.length + 1;
  const prevHash =
    missionState.logEntries.length > 0 ? missionState.logEntries[0].hash : "000000000000";
  const digest = await computeSha256(`${seq}|${missionState.nowMs}|${action}|${prevHash}`);
  missionState.logEntries.unshift({
    seq,
    time: getNyParts(missionState.nowMs).shortTime,
    action,
    detail,
    hash: digest.slice(0, 12),
  });
}

function renderConsole() {
  const orb = ORBITS[missionState.selectedOrbitId];
  const parts = getNyParts(missionState.nowMs);

  document.getElementById("mission-clock-readout").textContent = parts.formatted;
  updateEphemerisGeometry();

  const dot = document.getElementById("console-beacon-dot");
  const pill = document.getElementById("console-status-pill");
  const card = document.getElementById("telemetry-card");
  const badge = document.getElementById("telemetry-badge");

  dot.className = "beacon-dot";
  card.className = "telemetry-card";

  if (missionState.status === "hold") {
    dot.classList.add("is-hold");
    card.classList.add("is-hold");
    badge.className = "telemetry-badge state-hold";
    badge.textContent = "Flight Director hold";
    pill.textContent = "Awaiting human uplink";
  } else if (missionState.status === "snooze") {
    dot.classList.add("is-snooze");
    badge.className = "telemetry-badge state-nominal";
    badge.textContent = "Holding orbit 10m";
    pill.textContent = "Orbit held for 10m";
  } else if (missionState.status === "authorized") {
    card.classList.add("is-authorized");
    badge.className = "telemetry-badge state-authorized";
    badge.textContent = "Uplink authorized";
    pill.textContent = "Command verified, nominal";
  } else {
    badge.className = "telemetry-badge state-nominal";
    badge.textContent = "In orbit";
    pill.textContent = "Nominal, 3 orbits tracked";
  }

  for (const btn of document.querySelectorAll(".orbit-btn")) {
    btn.classList.toggle("is-selected", btn.dataset.orbit === missionState.selectedOrbitId);
  }

  document.getElementById("telemetry-window").textContent = orb.windowLabel;
  document.getElementById("telemetry-title").textContent = orb.title;
  document.getElementById("telemetry-desc").textContent = orb.desc;
  document.getElementById("telemetry-cadence").textContent = orb.cadence;
  document.getElementById("telemetry-blackout").textContent = orb.blackout;
  document.getElementById("telemetry-signal").textContent = missionState.signalLine;

  const holdEl = document.getElementById("uplink-hold");
  if (missionState.pendingCommand) {
    holdEl.hidden = false;
    document.getElementById("uplink-summary").textContent = missionState.pendingCommand.summary;
    document.getElementById("uplink-payload-code").textContent = JSON.stringify(
      missionState.pendingCommand.payload,
      null,
      2
    );
    document.getElementById("uplink-sha256").textContent = missionState.pendingCommand.sha256;
  } else {
    holdEl.hidden = true;
  }

  const listEl = document.getElementById("mission-log-list");
  listEl.replaceChildren();
  for (const entry of missionState.logEntries) {
    const li = document.createElement("li");
    li.className = "mission-log-item";
    const left = document.createElement("span");
    left.textContent = `#${entry.seq} ${entry.time} ${entry.action} (${entry.detail})`;
    const right = document.createElement("span");
    right.className = "mission-log-hash";
    right.textContent = `sha256:${entry.hash}`;
    li.append(left, right);
    listEl.append(li);
  }

  const n = missionState.logEntries.length;
  document.getElementById("mission-log-verified").textContent =
    `Chain valid (${n} ${n === 1 ? "entry" : "entries"})`;
}

function selectOrbit(orbitId) {
  if (!ORBITS[orbitId]) return;
  missionState.selectedOrbitId = orbitId;
  missionState.status = "nominal";
  missionState.pendingCommand = null;
  missionState.signalLine = `Tracking ${ORBITS[orbitId].title}. Click "Advance to pass" to enter its window.`;
  renderConsole();
}

async function advanceToPass() {
  const orb = ORBITS[missionState.selectedOrbitId];
  const cur = getNyParts(missionState.nowMs);
  const targetIso = `${cur.year}-${cur.month}-${cur.day}T${String(orb.hour).padStart(2, "0")}:${String(orb.minute).padStart(2, "0")}:00-05:00`;
  missionState.nowMs = Date.parse(targetIso);
  missionState.status = "hold";
  missionState.signalLine = `Pass acquired at ${String(orb.hour).padStart(2, "0")}:${String(orb.minute).padStart(2, "0")} EST. Read-only telemetry completed; outside command paused in Flight Director Hold.`;

  const sha256 = await computeSha256(JSON.stringify(orb.proposal.payload));
  missionState.pendingCommand = {
    action: orb.proposal.action,
    summary: orb.proposal.summary,
    payload: orb.proposal.payload,
    sha256,
  };

  await appendLog("ephemeris.pass_due", `${orb.id} acquired at ${String(orb.hour).padStart(2, "0")}:${String(orb.minute).padStart(2, "0")}`);
  await appendLog("uplink.held", `${orb.proposal.action} locked for human authorization`);
  renderConsole();
}

async function simulateEclipse8h() {
  missionState.nowMs += 8 * 3_600_000;
  missionState.selectedOrbitId = "portal";
  const orb = ORBITS.portal;
  missionState.status = "hold";
  missionState.signalLine =
    "Acquisition of Signal (AOS) after 8h Mac sleep eclipse. Missed passes coalesced via run_once and outside command locked for human approval.";

  const sha256 = await computeSha256(JSON.stringify(orb.proposal.payload));
  missionState.pendingCommand = {
    action: orb.proposal.action,
    summary: orb.proposal.summary,
    payload: orb.proposal.payload,
    sha256,
  };

  await appendLog("ephemeris.eclipse_aos", "8h sleep blackout recovered via run_once");
  await appendLog("uplink.held", `${orb.proposal.action} awaiting Flight Director sign-off`);
  renderConsole();
}

async function holdOrbit10m() {
  missionState.nowMs += 10 * 60_000;
  missionState.status = "snooze";
  missionState.pendingCommand = null;
  missionState.signalLine =
    "Orbit held for 10 minutes (snoozed). Queued passes remain safely parked until the hold expires.";
  await appendLog("task.snoozed", `${missionState.selectedOrbitId} held +10m`);
  renderConsole();
}

async function resolveUplink(authorized) {
  if (!missionState.pendingCommand) return;
  const action = missionState.pendingCommand.action;
  missionState.pendingCommand = null;
  if (authorized) {
    missionState.status = "authorized";
    missionState.signalLine = `Flight Director authorized ${action}. Checksum matched and consumed atomically in SQLite.`;
    await appendLog("approval.granted", `${action} uplinked after SHA-256 verification`);
  } else {
    missionState.status = "nominal";
    missionState.signalLine = `Command aborted. ${action} was never transmitted to the sandboxed worker.`;
    await appendLog("approval.rejected", `${action} aborted by human`);
  }
  renderConsole();
}

async function resetOrbit() {
  missionState.nowMs = INITIAL_EPOCH_MS;
  missionState.selectedOrbitId = "portal";
  missionState.status = "nominal";
  missionState.pendingCommand = null;
  missionState.logEntries = [];
  missionState.signalLine = "Tracking nominal. Next pass cached in SQLite (2.01 ms idle evaluation).";
  await appendLog("daemon.started", "exclusive lock acquired, 3 orbital tracks armed");
  renderConsole();
}

for (const btn of document.querySelectorAll(".orbit-btn")) {
  btn.addEventListener("click", () => selectOrbit(btn.dataset.orbit));
}
document.getElementById("btn-next-pass").addEventListener("click", () => void advanceToPass());
document.getElementById("btn-eclipse-8h").addEventListener("click", () => void simulateEclipse8h());
document.getElementById("btn-hold-10m").addEventListener("click", () => void holdOrbit10m());
document.getElementById("btn-reset-orbit").addEventListener("click", () => void resetOrbit());
document.getElementById("btn-authorize-uplink").addEventListener("click", () => void resolveUplink(true));
document.getElementById("btn-abort-uplink").addEventListener("click", () => void resolveUplink(false));

// --- Payload Bay Selector ---
const PACKS = {
  "portal-rounds": {
    title: "Portal revision rounds",
    path: "extensions/packs/portal-rounds",
    kind: "Code pack: browser telemetry, regression comparator, approval-gated uplink",
    desc: "Acquires portal offer tier and fee after each revision window, diffs against prior snapshots, drafts strategy in read-only AI mode, schedules a window-close countdown, and holds submission behind Flight Director approval.",
    caps: ["network: portal host only", "outsideEffects: true", "events: result.critical"],
    gate: "portal.submit_decision (human uplink required)",
    tools: ["browser-reader", "snapshot-diff", "macos-notifier", "alarm-notifier"],
  },
  "bill-renewal": {
    title: "Bill and renewal due",
    path: "extensions/packs/bill-renewal",
    kind: "Code pack: maildir or file trigger, countdown alerts, approval-gated ledger write",
    desc: "Parses vendor, amount, and due date from incoming maildir files or watched folders, arms N-day advance alerts plus due-day alarms, and holds mark-paid mutations behind human approval.",
    caps: ["filesystem.read: maildir / bills", "filesystem.write: ledger file", "outsideEffects: true"],
    gate: "billing.mark_paid (human uplink required)",
    tools: ["email-trigger", "file-watch", "macos-notifier", "alarm-notifier"],
  },
  "deploy-watch": {
    title: "Deploy watch",
    path: "extensions/packs/deploy-watch",
    kind: "Code pack: HMAC webhook sensor, AI log summary, escalating alert",
    desc: "Validates signed CI webhooks via a Keychain secret handle, summarizes failed logs without write permissions, escalates unacknowledged incidents, and holds pipeline reruns behind human approval.",
    caps: ["network: CI host", "secrets: ci_hmac (handle only)", "outsideEffects: true"],
    gate: "ops.rerun_pipeline (human uplink required)",
    tools: ["webhook", "macos-notifier", "alarm-notifier"],
  },
  "release-notes": {
    title: "Release notes watch (zero code)",
    path: "extensions/packs/release-notes-watch",
    kind: "Template-only pack: pure manifest.json, zero worker subprocesses",
    desc: "Assembled purely from existing common extensions with zero custom TypeScript, proving new missions can be mounted without touching core code.",
    caps: ["entrypoint: none", "aiModel: claude-sonnet-5-5", "outsideEffects: false"],
    gate: "None (read-only diff and notification)",
    tools: ["browser-reader", "snapshot-diff", "macos-notifier"],
  },
};

function selectPack(key) {
  const pack = PACKS[key];
  if (!pack) return;
  for (const tab of document.querySelectorAll(".pack-tab")) {
    const active = tab.dataset.pack === key;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  document.getElementById("pack-title").textContent = pack.title;
  document.getElementById("pack-path").textContent = pack.path;
  document.getElementById("pack-kind").textContent = pack.kind;
  document.getElementById("pack-desc").textContent = pack.desc;
  document.getElementById("pack-gate").textContent = pack.gate;

  const capsEl = document.getElementById("pack-caps");
  capsEl.replaceChildren();
  for (const cap of pack.caps) {
    const chip = document.createElement("span");
    chip.className = "cap-chip";
    chip.textContent = cap;
    capsEl.append(chip);
  }
  for (const item of document.querySelectorAll(".sensor-item")) {
    item.classList.toggle("is-used", pack.tools.includes(item.dataset.ext));
  }
}

for (const tab of document.querySelectorAll(".pack-tab")) {
  tab.addEventListener("click", () => selectPack(tab.dataset.pack));
}

// --- Code Tabs ---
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
  for (const p of codePanels) {
    const active = p.id === targetId;
    p.classList.toggle("is-active", active);
    p.hidden = !active;
  }
}

for (let i = 0; i < codeTabs.length; i++) {
  codeTabs[i].addEventListener("click", () => activateCodeTab(codeTabs[i]));
  codeTabs[i].addEventListener("keydown", (e) => {
    let next = i;
    if (e.key === "ArrowRight") next = (i + 1) % codeTabs.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + codeTabs.length) % codeTabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = codeTabs.length - 1;
    else return;
    e.preventDefault();
    codeTabs[next].focus();
    activateCodeTab(codeTabs[next]);
  });
}

// --- Copy Controls ---
async function copyText(button, text) {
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
  const def = button.dataset.labelDefault || "Copy";
  const done = button.dataset.labelCopied || "Copied";
  button.textContent = done;
  setTimeout(() => {
    button.textContent = def;
  }, 1800);
}

for (const btn of document.querySelectorAll(".copy-btn")) {
  btn.addEventListener("click", () => {
    let text = "";
    if (btn.dataset.copyTarget) {
      const el = document.querySelector(btn.dataset.copyTarget);
      text = el ? el.textContent || "" : "";
    } else if (btn.id === "copy-active-snippet") {
      const active = document.querySelector(".code-panel.is-active pre code");
      text = active ? active.textContent || "" : "";
    }
    void copyText(btn, text.trim());
  });
}

// Init
buildEphemerisSvg();
selectPack("portal-rounds");
void resetOrbit();
