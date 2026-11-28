import { beforeEach, expect, it, vi } from "vitest";
import { SyncSupervisor } from "./supervisor";

const manualSync = vi.hoisted(() => vi.fn(async () => ({ ok: true, combined: "Fully synced" })));
vi.mock("./cli", () => ({
  obIsAuthenticated: async () => true,
  obSyncConfigured: async () => true,
  obSyncOnce: manualSync,
}));

beforeEach(() => {
  vi.restoreAllMocks();
  manualSync.mockClear();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function runningSupervisor() {
  const sup = new SyncSupervisor();
  const native = { exitCode: null as number | null, signalCode: null, killed: false };
  const { promise, resolve } = deferred<{ failed: boolean }>();
  const child = Object.assign(promise, {
    pid: 1234,
    nodeChildProcess: native,
    kill: vi.fn(() => { native.killed = true; }),
  });
  const internals = sup as unknown as {
    child: typeof child | null;
    groupedChild: typeof child;
    verifiedChild: typeof child;
  };
  internals.child = child;
  internals.groupedChild = child;
  internals.verifiedChild = child;
  sup.state = "running";
  const start = vi.spyOn(sup, "start").mockImplementation(() => {});
  return {
    sup, child, start,
    finish(code: number) {
      native.exitCode = code;
      internals.child = null;
      sup.state = "stopped";
      resolve({ failed: code !== 0 });
    },
  };
}

it("holds start and manual Sync until the edit callback returns, then resumes once", async () => {
  const { sup, child, start, finish } = runningSupervisor();
  const callback = deferred<string>();
  const run = vi.fn(() => callback.promise);
  const edit = sup.withPausedForEdit(run);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  expect(await sup.syncNow()).toMatchObject({ ok: false });
  finish(0);
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(await sup.syncNow()).toMatchObject({ ok: false });
  expect(start).not.toHaveBeenCalled();
  expect(manualSync).not.toHaveBeenCalled();
  callback.resolve("edited");
  expect(await edit).toBe("edited");
  expect(start).toHaveBeenCalledOnce();
});

it("resumes Sync after mutation failure", async () => {
  const { sup, start, finish } = runningSupervisor();
  const edit = sup.withPausedForEdit(() => { throw Error("synthetic failure"); });
  finish(0);
  await expect(edit).rejects.toThrow("synthetic failure");
  expect(start).toHaveBeenCalledOnce();
});

it("fails closed without a running child", async () => {
  const run = vi.fn();
  await expect(new SyncSupervisor().withPausedForEdit(run)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});

it("fails closed at ten seconds and resumes only after a late clean exit", async () => {
  vi.useFakeTimers();
  try {
    const { sup, start, finish } = runningSupervisor();
    const run = vi.fn();
    const pending = expect(sup.withPausedForEdit(run)).rejects.toThrow("Sync did not stop; no edit applied");
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(run).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(await sup.syncNow()).toMatchObject({ ok: false });
    expect(sup.getLogs().some(({ line }) => line.includes("safe-edit pause timeout") && line.includes("exitCode=null"))).toBe(true);
    finish(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("leaves the edit unapplied after a nonzero exit", async () => {
  const { sup, start, finish } = runningSupervisor();
  const run = vi.fn();
  const edit = sup.withPausedForEdit(run);
  finish(1);
  await expect(edit).rejects.toThrow("Sync exit was not confirmed; no edit applied");
  expect(run).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("honors a concurrent operator stop without resending SIGTERM or restarting", async () => {
  const { sup, child, start, finish } = runningSupervisor();
  const run = vi.fn();
  const edit = sup.withPausedForEdit(run);
  sup.stop();
  finish(0);
  await expect(edit).rejects.toThrow("Sync exit was not confirmed; no edit applied");
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  expect(run).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("blocks a continuous start while a manual Sync is in flight", async () => {
  const sup = new SyncSupervisor();
  const result = { ok: true, combined: "Fully synced" };
  const pending = deferred<typeof result>();
  manualSync.mockImplementationOnce(() => pending.promise);
  const manual = sup.syncNow();
  sup.start();
  expect(sup.state).toBe("stopped");
  expect(await sup.syncNow()).toMatchObject({ ok: false });
  pending.resolve(result);
  expect(await manual).toMatchObject({ ok: true });
  expect(manualSync).toHaveBeenCalledOnce();
});
