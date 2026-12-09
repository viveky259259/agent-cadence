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
  liveRunning: true,
  lastTickWallMs: 0,
};

// --- Live 60fps Hero Orbital Canvas (Concentric Arcs, Moving Satellites, Pinpoint Stars) ---
function initHeroOrbitalCanvas() {
  const canvas = document.getElementById("hero-orbital-canvas");
  const heroStage = document.querySelector(".hero-stage");
  const heroBg = document.querySelector(".hero-bg");
  if (!canvas || !heroStage) return;

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  let width = 0;
  let height = 0;
  let dpr = 1;

  // Deterministic pinpoint star field (subtle, concentrated in upper-left void)
  const stars = Array.from({ length: 48 }, (_, i) => {
    const s1 = Math.sin(i * 127.1 + 311.7) * 43758.5453;
    const s2 = Math.sin(i * 269.5 + 183.3) * 43758.5453;
    const s3 = Math.sin(i * 419.2 + 97.1) * 43758.5453;
    return {
      x: s1 - Math.floor(s1),
      y: (s2 - Math.floor(s2)) * 0.78,
      r: 0.55 + (s3 - Math.floor(s3)) * 0.85,
      phase: (s3 - Math.floor(s3)) * Math.PI * 2,
      speed: 0.4 + (s1 - Math.floor(s1)) * 0.9,
    };
  });

  // 3 orbital bodies gliding along graceful planetary-limb arcs
  const orbiters = [
    {
      radiusFactor: 0.62,
      speed: 0.055,
      phase: 3.65,
      color: "232, 184, 109", // horizon gold
      size: 2.6,
      trailLen: 0.34,
    },
    {
      radiusFactor: 0.72,
      speed: 0.036,
      phase: 4.18,
      color: "137, 180, 232", // limb cerulean
      size: 2.1,
      trailLen: 0.28,
    },
    {
      radiusFactor: 0.83,
      speed: 0.024,
      phase: 3.35,
      color: "244, 247, 251", // starlight
      size: 1.7,
      trailLen: 0.22,
    },
  ];

  function resize() {
    const rect = heroStage.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = rect.width;
    height = rect.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  resize();
  window.addEventListener("resize", resize);

  // Subtle pointer depth parallax on desktop
  if (!reducedMotion && heroBg) {
    heroStage.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "mouse") return;
      const rect = heroStage.getBoundingClientRect();
      const nx = (e.clientX - rect.left) / rect.width - 0.5;
      const ny = (e.clientY - rect.top) / rect.height - 0.5;
      heroBg.style.setProperty("--parallax-x", `${(-nx * 14).toFixed(1)}px`);
      heroBg.style.setProperty("--parallax-y", `${(-ny * 10).toFixed(1)}px`);
    });
    heroStage.addEventListener("pointerleave", () => {
      heroBg.style.setProperty("--parallax-x", "0px");
      heroBg.style.setProperty("--parallax-y", "0px");
    });
  }

  let startTs = performance.now();

  function drawFrame(nowTs) {
    const t = reducedMotion ? 0 : (nowTs - startTs) / 1000;
    ctx.clearRect(0, 0, width, height);

    // 1. Subtle pinpoint stars
    for (const st of stars) {
      const alpha = 0.14 + 0.18 * (0.5 + 0.5 * Math.sin(t * st.speed + st.phase));
      ctx.fillStyle = `rgba(244, 247, 251, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(st.x * width, st.y * height, st.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Center of planetary curvature sits below the lower-right edge of the hero
    const cx = width * 0.98;
    const cy = height * 1.48;
    const baseR = Math.max(width, height) * 1.06;

    // 2. Hairline concentric orbital tracks curving cleanly over the planet's limb
    for (const orb of orbiters) {
      const r = baseR * orb.radiusFactor;

      ctx.save();
      ctx.strokeStyle = `rgba(${orb.color}, 0.11)`;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 7]);
      ctx.beginPath();
      ctx.arc(cx, cy, r, Math.PI * 1.0, Math.PI * 1.56);
      ctx.stroke();
      ctx.restore();

      // Compute active orbiter angle sweeping smoothly across the visible arc [PI*1.04 .. PI*1.52]
      const span = Math.PI * 0.48;
      const startAngle = Math.PI * 1.04;
      const progress = ((t * orb.speed + orb.phase) % 1 + 1) % 1;
      const angle = startAngle + progress * span;

      // Fading orbital wake arc behind the satellite
      const trailStart = Math.max(startAngle, angle - orb.trailLen);
      const segments = 24;
      for (let s = 0; s < segments; s++) {
        const a0 = trailStart + ((angle - trailStart) * s) / segments;
        const a1 = trailStart + ((angle - trailStart) * (s + 1)) / segments;
        const frac = (s + 1) / segments;
        ctx.strokeStyle = `rgba(${orb.color}, ${(frac * frac * 0.55).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(cx, cy, r, a0, a1);
        ctx.stroke();
      }

      // Orbiter beacon dot + soft halo
      const ox = cx + r * Math.cos(angle);
      const oy = cy + r * Math.sin(angle);

      const glow = ctx.createRadialGradient(ox, oy, 0, ox, oy, orb.size * 6);
      glow.addColorStop(0, `rgba(${orb.color}, 0.55)`);
      glow.addColorStop(1, `rgba(${orb.color}, 0)`);
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(ox, oy, orb.size * 6, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = `rgba(${orb.color}, 0.98)`;
      ctx.beginPath();
      ctx.arc(ox, oy, orb.size, 0, Math.PI * 2);
      ctx.fill();
    }

    if (!reducedMotion && !document.hidden) {
      requestAnimationFrame(drawFrame);
    }
  }

  requestAnimationFrame(drawFrame);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !reducedMotion) {
      startTs = performance.now();
      requestAnimationFrame(drawFrame);
    }
  });
}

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
      ring.classList.toggle("beacon-ring-active", active && (sim.status === "hold" || sim.liveRunning));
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

  const liveBtn = document.getElementById("btn-toggle-live");
  if (liveBtn) {
    const active = sim.liveRunning && sim.status !== "hold";
    liveBtn.textContent = active ? "Pause orbit" : "Resume orbit";
    liveBtn.setAttribute("aria-pressed", String(active));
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
  sim.liveRunning = true;
  sim.signal = "Tracking nominal. Next pass cached in SQLite (2.01 ms idle sweep).";
  await appendAudit("daemon.started", "exclusive lock acquired, 3 passes armed");
  renderSim();
}

function toggleLiveOrbit() {
  sim.liveRunning = !sim.liveRunning;
  if (sim.liveRunning && sim.status === "hold") {
    sim.pending = null;
    sim.status = "nominal";
  }
  renderSim();
}

// Gentle real-time simulated clock drift (1 simulated minute every 2 seconds while nominal)
function startLiveSimTicker() {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reducedMotion) return;

  setInterval(() => {
    if (document.hidden || !sim.liveRunning || sim.status === "hold") return;
    sim.nowMs += 30_000; // +30s simulated every 1s so the cursor visibly glides along the 24h orbit
    const parts = getNyParts(sim.nowMs);
    document.getElementById("sim-clock").textContent = parts.formatted;
    updateTrackCursor();
  }, 1000);
}

for (const btn of document.querySelectorAll("[data-orbit]")) {
  btn.addEventListener("click", () => selectOrbit(btn.dataset.orbit));
}
document.getElementById("btn-advance-pass").addEventListener("click", () => void advanceToPass());
document.getElementById("btn-sleep-8h").addEventListener("click", () => void simulateSleep8h());
document.getElementById("btn-snooze-10m").addEventListener("click", () => void snooze10m());
document.getElementById("btn-toggle-live").addEventListener("click", () => toggleLiveOrbit());
document.getElementById("btn-reset-sim").addEventListener("click", () => void resetSim());
document.getElementById("btn-authorize").addEventListener("click", () => void decideUplink(true));
document.getElementById("btn-abort").addEventListener("click", () => void decideUplink(false));

// --- Typed Invocations Strip (v1.1.0) ---
const INVOCATIONS = {
  agentic: {
    title: "Agentic AI invocation",
    action: "core.agent_invoke",
    desc: "Issuer supplies the AI runner, prompt, system prompt, model, cwd, allowed tools, and Keychain secretEnv. Supports both local agent CLIs and HTTP agent endpoints with full secret redaction.",
    options: "claude-sdk · claude-cli · codex-cli · gemini-cli · http-agent · custom-cli",
    gate: "Read-only / propose-only run directly; allow-writes requires human approval",
    code: `agent-cadence tasks add \\
  --title "Morning PR triage" \\
  --schedule "every weekday at 9am" \\
  --type agentic --runner claude-cli \\
  --cwd ~/repo --permission-mode read-only \\
  --prompt "Summarize open PRs and flag failing checks"`,
  },
  http: {
    title: "HTTP / Webhook request",
    action: "core.http_request",
    desc: "Invoke any REST or webhook endpoint with custom headers, expected status codes, timeouts, and Keychain-backed Authorization secrets that never appear raw in logs.",
    options: "GET · HEAD · POST · PUT · PATCH · DELETE · authSecret · expectedStatus",
    gate: "GET/HEAD run read-only; POST/PUT/PATCH/DELETE require human approval by default",
    code: `agent-cadence tasks add \\
  --title "API health check" \\
  --schedule "every 5 minutes" \\
  --type http --method GET \\
  --url https://api.example.com/health \\
  --expected-status 200`,
  },
  shell: {
    title: "Shell / Local command",
    action: "core.shell_exec",
    desc: "Invoke a local binary or script via safe execFile spawning with explicit args, working directory, wall-clock timeout, and Keychain secretEnv injection.",
    options: "command · args · cwd · secretEnv · timeoutMs · --read-only",
    gate: "Human approval required by default (pass --read-only for read-only commands)",
    code: `agent-cadence tasks add \\
  --title "Disk usage check" \\
  --schedule "every hour" \\
  --type shell --command df --arg -h \\
  --read-only`,
  },
  notify: {
    title: "Notification / Human reminder",
    action: "core.notify",
    desc: "Deliver scheduled reminders through an installed notifier extension or the built-in macOS/audit alert channel, with optional acknowledgement escalation.",
    options: "message · severity (info|warn|critical) · sound · --require-ack · notifierId",
    gate: "None (optional --require-ack holds task in Needs Attention until acknowledged)",
    code: `agent-cadence tasks add \\
  --title "Standup check-in" \\
  --schedule "every weekday at 10am" \\
  --type notify --severity warn \\
  --message "Join standup room" --require-ack`,
  },
  extension: {
    title: "Extension action or multi-step pipeline",
    action: "<extension-action-id>",
    desc: "Invoke any action or comparator contributed by an installed extension, or compose multi-step pipelines with conditions, retries, and idempotency keys via MCP or HTTP.",
    options: "kind: extension (actionId + input) · kind: pipeline (steps[]) · list_invocation_options",
    gate: "Enforces hasOutsideEffects declared by each extension action",
    code: `agent-cadence tasks add \\
  --title "Custom extension run" \\
  --schedule "every day at 8am" \\
  --type extension --action hello.greet \\
  --input-json '{"name":"mission-control"}'`,
  },
};

function selectInvocation(key) {
  const item = INVOCATIONS[key];
  if (!item) return;
  for (const tab of document.querySelectorAll("[data-inv]")) {
    const active = tab.dataset.inv === key;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  document.getElementById("inv-title").textContent = item.title;
  document.getElementById("inv-action").textContent = item.action;
  document.getElementById("inv-desc").textContent = item.desc;
  document.getElementById("inv-options").textContent = item.options;
  document.getElementById("inv-gate").textContent = item.gate;
  document.getElementById("inv-code").textContent = item.code;
}

for (const tab of document.querySelectorAll("[data-inv]")) {
  tab.addEventListener("click", () => selectInvocation(tab.dataset.inv));
}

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
initHeroOrbitalCanvas();
buildTrackSvg();
selectInvocation("agentic");
selectPack("portal-rounds");
void resetSim();
startLiveSimTicker();
