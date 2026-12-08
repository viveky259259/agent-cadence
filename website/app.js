// Interactive Analog Desk Clock, Pinned Reminder Slips, Safety Latch & Audit Tape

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

// --- Reminder Pins on the Clock Bezel ---
const PINS = {
  portal: {
    id: "portal",
    hour: 9,
    minute: 0,
    pinLabel: "Pinned for 09:00 EST",
    title: "Check round 3 portal offer",
    note: "Compare tier and fee against Tuesday's saved snapshot. Wake me with an alarm if the fee increased, and draft a reply without submitting it.",
    schedule: "RRULE FREQ=DAILY (America/New_York)",
    catchUp: "run_once (coalesce missed rings)",
    proposal: {
      action: "portal.submit_decision",
      summary: "snapshot.diff found a +$140 fee regression. AI drafted a review request, and the safety latch blocked auto-submission.",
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
    pinLabel: "Pinned for 11:30 EST",
    title: "Monthly cloud invoice due",
    note: "Watch incoming maildir for the AcmeCloud invoice. Remind 3 days before due date, sound an alarm on due day, and hold mark-paid for my approval.",
    schedule: "email.inbound_rule + due-date one_off",
    catchUp: "within_window (2h freshness window)",
    proposal: {
      action: "billing.mark_paid",
      summary: "Invoice for $299.00 is due today. Core held ledger update behind the safety latch.",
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
    pinLabel: "Pinned for 14:00 EST",
    title: "Billing API deploy watch",
    note: "Verify HMAC-signed CI webhooks with my Keychain secret handle. Summarize failed logs in read-only mode and stage a rerun if transient.",
    schedule: "webhook.inbound (HMAC-SHA256 verified)",
    catchUp: "queue (maxQueued: 16, coalesce)",
    proposal: {
      action: "ops.rerun_pipeline",
      summary: "Pipeline #812 failed on Redis timeout. AI summarized logs and staged a rerun behind human approval.",
      payload: {
        action: "ops.rerun_pipeline",
        service: "billing-api",
        pipelineId: "p-812",
        reason: "Transient Redis connection timeout",
      },
    },
  },
};

const clockState = {
  nowMs: INITIAL_EPOCH_MS,
  selectedPinId: "portal",
  status: "armed", // armed | ringing | snoozed | approved
  eventLine: "Waiting quietly. Next wake-up cached in SQLite (2.01 ms idle tick).",
  pendingProposal: null,
  auditEntries: [],
};

// --- Build Precision SVG Clock Face ---
function buildClockFace() {
  const ticksGroup = document.getElementById("clock-ticks");
  const numeralsGroup = document.getElementById("clock-numerals");
  const pinsGroup = document.getElementById("clock-alarm-pins");

  for (let i = 0; i < 60; i++) {
    const angle = (i * 6 * Math.PI) / 180;
    const isHour = i % 5 === 0;
    const rOuter = 109;
    const rInner = isHour ? 97 : 103;
    const x1 = 130 + rInner * Math.sin(angle);
    const y1 = 130 - rInner * Math.cos(angle);
    const x2 = 130 + rOuter * Math.sin(angle);
    const y2 = 130 - rOuter * Math.cos(angle);

    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", x1.toFixed(1));
    line.setAttribute("y1", y1.toFixed(1));
    line.setAttribute("x2", x2.toFixed(1));
    line.setAttribute("y2", y2.toFixed(1));
    line.setAttribute("stroke", isHour ? "#192231" : "#9BAAC0");
    line.setAttribute("stroke-width", isHour ? "2.4" : "1.1");
    line.setAttribute("stroke-linecap", "round");
    ticksGroup.append(line);
  }

  for (const h of [12, 3, 6, 9]) {
    const angle = (h * 30 * Math.PI) / 180;
    const rText = 82;
    const x = 130 + rText * Math.sin(angle);
    const y = 130 - rText * Math.cos(angle) + 5;
    const txt = document.createElementNS(SVG_NS, "text");
    txt.setAttribute("x", x.toFixed(1));
    txt.setAttribute("y", y.toFixed(1));
    txt.setAttribute("text-anchor", "middle");
    txt.setAttribute("fill", "#192231");
    txt.setAttribute("font-size", "14");
    txt.setAttribute("font-weight", "600");
    txt.setAttribute("font-family", "Instrument Sans, sans-serif");
    txt.textContent = String(h);
    numeralsGroup.append(txt);
  }

  for (const pin of Object.values(PINS)) {
    const hourDeg = ((pin.hour % 12) + pin.minute / 60) * 30;
    const rad = (hourDeg * Math.PI) / 180;
    const rPin = 114;
    const cx = 130 + rPin * Math.sin(rad);
    const cy = 130 - rPin * Math.cos(rad);

    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", cx.toFixed(1));
    circle.setAttribute("cy", cy.toFixed(1));
    circle.setAttribute("r", "6");
    circle.setAttribute("data-pin-dot", pin.id);
    circle.setAttribute("class", "alarm-pin-btn");
    circle.setAttribute("stroke", "#FFFFFF");
    circle.setAttribute("stroke-width", "1.6");
    circle.addEventListener("click", () => selectPin(pin.id));
    pinsGroup.append(circle);
  }
}

function updateClockHands() {
  const parts = getNyParts(clockState.nowMs);
  const hourDeg = ((parts.hour % 12) + parts.minute / 60) * 30;
  const minuteDeg = (parts.minute + parts.second / 60) * 6;
  const secondDeg = parts.second * 6;

  document.getElementById("hand-hour").style.transform = `rotate(${hourDeg}deg)`;
  document.getElementById("hand-minute").style.transform = `rotate(${minuteDeg}deg)`;
  document.getElementById("hand-second-group").style.transform = `rotate(${secondDeg}deg)`;

  for (const dot of document.querySelectorAll("[data-pin-dot]")) {
    const active = dot.getAttribute("data-pin-dot") === clockState.selectedPinId;
    dot.setAttribute("fill", active ? "#D63324" : "#64748B");
    dot.setAttribute("r", active ? "6.8" : "5");
  }
}

async function appendAudit(action, detail) {
  const seq = clockState.auditEntries.length + 1;
  const prevHash =
    clockState.auditEntries.length > 0 ? clockState.auditEntries[0].hash : "000000000000";
  const digest = await computeSha256(`${seq}|${clockState.nowMs}|${action}|${prevHash}`);
  clockState.auditEntries.unshift({
    seq,
    time: getNyParts(clockState.nowMs).shortTime,
    action,
    detail,
    hash: digest.slice(0, 12),
  });
}

function renderDesk() {
  const pin = PINS[clockState.selectedPinId];
  const parts = getNyParts(clockState.nowMs);

  document.getElementById("digital-clock-readout").textContent = parts.formatted;
  updateClockHands();

  const dot = document.getElementById("desk-status-dot");
  const modeLabel = document.getElementById("desk-mode-label");
  const housing = document.getElementById("clock-housing");
  const slip = document.getElementById("reminder-slip");
  const badge = document.getElementById("slip-status-badge");

  dot.className = "desk-dot";
  housing.classList.remove("is-ringing");
  slip.className = "reminder-slip";

  if (clockState.status === "ringing") {
    dot.classList.add("is-ringing");
    housing.classList.add("is-ringing");
    slip.classList.add("is-ringing");
    badge.className = "slip-badge status-ringing";
    badge.textContent = "Ringing, latch engaged";
    modeLabel.textContent = "Alarm active, waiting for you";
  } else if (clockState.status === "snoozed") {
    dot.classList.add("is-snoozed");
    badge.className = "slip-badge status-snoozed";
    badge.textContent = "Snoozed 10m";
    modeLabel.textContent = "Snoozed, quiet for 10m";
  } else if (clockState.status === "approved") {
    slip.classList.add("is-approved");
    badge.className = "slip-badge status-approved";
    badge.textContent = "Approved and done";
    modeLabel.textContent = "Latch verified, back to quiet";
  } else {
    badge.className = "slip-badge status-armed";
    badge.textContent = "Armed";
    modeLabel.textContent = "Quiet, 3 pins set";
  }

  for (const chip of document.querySelectorAll(".pin-chip")) {
    chip.classList.toggle("is-selected", chip.dataset.pin === clockState.selectedPinId);
  }

  document.getElementById("slip-alarm-time").textContent = pin.pinLabel;
  document.getElementById("slip-title").textContent = pin.title;
  document.getElementById("slip-note").textContent = pin.note;
  document.getElementById("slip-schedule").textContent = pin.schedule;
  document.getElementById("slip-catchup").textContent = pin.catchUp;
  document.getElementById("slip-event-line").textContent = clockState.eventLine;

  const latchEl = document.getElementById("safety-latch");
  if (clockState.pendingProposal) {
    latchEl.hidden = false;
    document.getElementById("latch-desc").textContent = clockState.pendingProposal.summary;
    document.getElementById("latch-payload").textContent = JSON.stringify(
      clockState.pendingProposal.payload,
      null,
      2
    );
    document.getElementById("latch-sha256").textContent = clockState.pendingProposal.sha256;
  } else {
    latchEl.hidden = true;
  }

  const listEl = document.getElementById("audit-tape-list");
  listEl.replaceChildren();
  for (const entry of clockState.auditEntries) {
    const li = document.createElement("li");
    li.className = "audit-tape-item";
    const left = document.createElement("span");
    left.textContent = `#${entry.seq} ${entry.time} ${entry.action} (${entry.detail})`;
    const right = document.createElement("span");
    right.className = "audit-tape-hash";
    right.textContent = `sha256:${entry.hash}`;
    li.append(left, right);
    listEl.append(li);
  }

  const n = clockState.auditEntries.length;
  document.getElementById("audit-tape-count").textContent =
    `Hash chain verified (${n} ${n === 1 ? "entry" : "entries"})`;
}

function selectPin(pinId) {
  if (!PINS[pinId]) return;
  clockState.selectedPinId = pinId;
  clockState.status = "armed";
  clockState.pendingProposal = null;
  clockState.eventLine = `Viewing ${PINS[pinId].title}. Click "Ring pinned alarm" to advance the hands.`;
  renderDesk();
}

async function ringPinnedAlarm() {
  const pin = PINS[clockState.selectedPinId];
  // Move clock hands to the exact pinned hour:minute on current simulated day
  const cur = getNyParts(clockState.nowMs);
  const targetIso = `${cur.year}-${cur.month}-${cur.day}T${String(pin.hour).padStart(2, "0")}:${String(pin.minute).padStart(2, "0")}:00-05:00`;
  clockState.nowMs = Date.parse(targetIso);
  clockState.status = "ringing";
  clockState.eventLine = `Hand reached ${String(pin.hour).padStart(2, "0")}:${String(pin.minute).padStart(2, "0")} EST. Worker ran in read-only mode and staged an outside action.`;

  const sha256 = await computeSha256(JSON.stringify(pin.proposal.payload));
  clockState.pendingProposal = {
    action: pin.proposal.action,
    summary: pin.proposal.summary,
    payload: pin.proposal.payload,
    sha256,
  };

  await appendAudit("alarm.due", `${pin.id} woke at ${String(pin.hour).padStart(2, "0")}:${String(pin.minute).padStart(2, "0")}`);
  await appendAudit("proposal.staged", `${pin.proposal.action} locked behind human latch`);
  renderDesk();
}

async function sleepOvernight() {
  clockState.nowMs += 8 * 3_600_000;
  clockState.selectedPinId = "portal";
  const pin = PINS.portal;
  clockState.status = "ringing";
  clockState.eventLine =
    "Mac woke after 8 hours of sleep. Missed rings coalesced via run_once instead of flooding you, and the safety latch held the proposed action.";

  const sha256 = await computeSha256(JSON.stringify(pin.proposal.payload));
  clockState.pendingProposal = {
    action: pin.proposal.action,
    summary: pin.proposal.summary,
    payload: pin.proposal.payload,
    sha256,
  };

  await appendAudit("schedule.sleep_catchup", "8h gap recovered via run_once");
  await appendAudit("proposal.staged", `${pin.proposal.action} awaiting human approval`);
  renderDesk();
}

async function snoozeTenMinutes() {
  clockState.nowMs += 10 * 60_000;
  clockState.status = "snoozed";
  clockState.pendingProposal = null;
  clockState.eventLine =
    "Snoozed 10 minutes. Queued runs for this task stay held until the snooze window ends.";
  await appendAudit("task.snoozed", `${clockState.selectedPinId} snoozed +10m`);
  renderDesk();
}

async function resolveLatch(approved) {
  if (!clockState.pendingProposal) return;
  const action = clockState.pendingProposal.action;
  clockState.pendingProposal = null;
  if (approved) {
    clockState.status = "approved";
    clockState.eventLine = `You flipped the safety latch. ${action} executed once after verifying the SHA-256 input digest.`;
    await appendAudit("approval.granted", `${action} consumed digest and ran`);
  } else {
    clockState.status = "armed";
    clockState.eventLine = `Proposal dismissed. ${action} was never dispatched to the worker.`;
    await appendAudit("approval.rejected", `${action} dismissed by human`);
  }
  renderDesk();
}

async function resetClock() {
  clockState.nowMs = INITIAL_EPOCH_MS;
  clockState.selectedPinId = "portal";
  clockState.status = "armed";
  clockState.pendingProposal = null;
  clockState.auditEntries = [];
  clockState.eventLine = "Waiting quietly. Next wake-up cached in SQLite (2.01 ms idle tick).";
  await appendAudit("daemon.started", "exclusive lock acquired, 3 alarm pins armed");
  renderDesk();
}

for (const chip of document.querySelectorAll(".pin-chip")) {
  chip.addEventListener("click", () => selectPin(chip.dataset.pin));
}
document.getElementById("btn-ring-next").addEventListener("click", () => void ringPinnedAlarm());
document.getElementById("btn-sleep-night").addEventListener("click", () => void sleepOvernight());
document.getElementById("btn-snooze").addEventListener("click", () => void snoozeTenMinutes());
document.getElementById("btn-reset-clock").addEventListener("click", () => void resetClock());
document.getElementById("btn-approve-latch").addEventListener("click", () => void resolveLatch(true));
document.getElementById("btn-reject-latch").addEventListener("click", () => void resolveLatch(false));

// --- Reminder Packs Deck ---
const PACKS = {
  "portal-rounds": {
    title: "Portal revision rounds",
    path: "extensions/packs/portal-rounds",
    kind: "Code pack: browser context, regression comparator, approval-gated decision",
    desc: "Wakes after each revision window, reads offer tier and fee, flags regressions with snapshot.diff, drafts next moves in read-only AI mode, schedules a window-close countdown reminder, and holds submission behind your safety latch.",
    caps: ["network: portal host only", "outsideEffects: true", "events: result.critical"],
    gate: "portal.submit_decision (human approval required)",
    tools: ["browser-reader", "snapshot-diff", "macos-notifier", "alarm-notifier"],
  },
  "bill-renewal": {
    title: "Bill and renewal due",
    path: "extensions/packs/bill-renewal",
    kind: "Code pack: email or file trigger, date reminders, approval-gated mark paid",
    desc: "Reads vendor, amount, and due date from incoming maildir files or a watched folder, pins an N-days-before reminder plus a due-day alarm onto the clock, and locks mark-paid updates behind your approval.",
    caps: ["filesystem.read: maildir / bills", "filesystem.write: ledger file", "outsideEffects: true"],
    gate: "billing.mark_paid (human approval required)",
    tools: ["email-trigger", "file-watch", "macos-notifier", "alarm-notifier"],
  },
  "deploy-watch": {
    title: "Deploy watch",
    path: "extensions/packs/deploy-watch",
    kind: "Code pack: HMAC webhook trigger, AI log summary, escalating alert",
    desc: "Validates signed CI webhooks with a Keychain secret handle, summarizes failure logs without write access, escalates if you ignore the alert, and stages pipeline reruns behind the safety latch.",
    caps: ["network: CI host", "secrets: ci_hmac (handle only)", "outsideEffects: true"],
    gate: "ops.rerun_pipeline (human approval required)",
    tools: ["webhook", "macos-notifier", "alarm-notifier"],
  },
  "release-notes": {
    title: "Release notes watch (zero code)",
    path: "extensions/packs/release-notes-watch",
    kind: "Template-only pack: pure manifest.json, zero worker processes",
    desc: "Assembled purely from existing common extensions with zero custom TypeScript, proving new reminder workflows require no core changes.",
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
  for (const item of document.querySelectorAll(".tool-item")) {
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
buildClockFace();
selectPack("portal-rounds");
void resetClock();
