import assert from "node:assert/strict";
import test from "node:test";
import { CyclicDependencyError } from "@agents-clock/core";
import { createTestCore } from "../helpers.js";

test("Dependencies enforce B-after-A ordering, reject cycles, and deadlines emit countdown + missed events", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  const emittedTypes: string[] = [];
  h.core.events.subscribe((ev) => {
    emittedTypes.push(`${ev.type}:${ev.taskId ?? ""}:${String(ev.payload.offsetMinutes ?? "")}`);
  });

  try {
    const taskA = h.core.createTask({
      id: "dep-a",
      title: "Task A",
      schedules: [{ kind: "one_off", at: "2026-12-07T10:20:00Z", timezone: "UTC" }],
    });

    const taskB = h.core.createTask({
      id: "dep-b",
      title: "Task B after A",
      dependencies: [{ taskId: taskA.id, mode: "after_completion" }],
      schedules: [{ kind: "one_off", at: "2026-12-07T10:05:00Z", timezone: "UTC" }],
      deadline: {
        dueAt: "2026-12-07T11:00:00Z",
        timezone: "UTC",
        countdownMinutes: [60, 30, 5],
      },
    });

    // Cycle check: A -> B -> A must reject
    assert.throws(
      () => {
        h.core.createTask({
          id: taskA.id,
          title: "Cycle",
          dependencies: [{ taskId: taskB.id, mode: "after_completion" }],
        });
      },
      (err) => err instanceof CyclicDependencyError
    );

    // At 10:06, B's schedule passed, AND 60-min deadline countdown fires,
    // but B MUST NOT run because A is not yet done!
    h.clock.advanceByMs(6 * 60_000);
    await h.core.tick();
    assert.equal(h.core.getTaskLogs(taskB.id).runs.length, 0);
    assert.ok(emittedTypes.includes(`deadline.approaching:${taskB.id}:60`));

    // At 10:31, A completes AND 30-min deadline countdown fires AND B becomes eligible and runs!
    h.clock.advanceByMs(25 * 60_000);
    await h.core.tick(); // completes A
    await h.core.tick(); // runs unblocked B
    assert.equal(h.core.getTask(taskA.id)?.state, "done");
    assert.equal(h.core.getTaskLogs(taskB.id).runs.length, 1);
    assert.equal(h.core.getTask(taskB.id)?.state, "done");
    assert.ok(emittedTypes.includes(`deadline.approaching:${taskB.id}:30`));

    // Deadline task that misses deadline emits deadline.missed once
    const taskLate = h.core.createTask({
      id: "late-task",
      title: "Missed deadline task",
      schedules: [{ kind: "one_off", at: "2026-12-07T12:00:00Z", timezone: "UTC" }],
      deadline: {
        dueAt: "2026-12-07T11:00:00Z",
        timezone: "UTC",
        countdownMinutes: [15],
      },
    });
    h.clock.advanceByMs(40 * 60_000); // 11:11Z
    await h.core.tick();
    await h.core.tick();
    const missedEvents = h.core.queryAudit({
      taskId: taskLate.id,
      action: "deadline.missed",
    });
    assert.equal(missedEvents.length, 1);
  } finally {
    await h.cleanup();
  }
});
