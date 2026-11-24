import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Callback = (err: Error | null, stdout: string) => void;
interface Call { args: string[]; options: { timeout?: number; killSignal?: string }; cb: Callback }

const calls: Call[] = [];

vi.mock("node:child_process", () => ({
  execFile: vi.fn((_cmd: string, args: string[], options: Call["options"], cb: Callback) => {
    calls.push({ args, options, cb });
  }),
}));

const { HookServer } = await import("../src/hook-server");
const { SessionManager } = await import("../src/session-manager");

const SESSION_A = "sess-aaaa-1111";
const SESSION_B = "sess-bbbb-2222";

let manager: InstanceType<typeof SessionManager>;
let server: InstanceType<typeof HookServer>;
let baseUrl: string;

async function post(event: string, body: object): Promise<Response> {
  return fetch(`${baseUrl}/hooks/${event}`, { method: "POST", body: JSON.stringify(body) });
}

/** Wait for the post-response lookup to be scheduled. */
const tick = () => new Promise((r) => setTimeout(r, 10));

beforeEach(async () => {
  calls.length = 0;
  manager = new SessionManager();
  server = new HookServer(manager, 0, { permissionTimeoutMs: 5_000 });
  await server.start();
  baseUrl = `http://127.0.0.1:${server.listeningPort}`;
});

afterEach(async () => {
  await server.stop();
  manager.stop();
});

describe("HookServer PID lookup", () => {
  it("bounds lsof with a SIGKILL timeout and skips blocking kernel calls", async () => {
    await post("SessionStart", { session_id: SESSION_A });
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("-b");
    expect(calls[0].options.timeout).toBeGreaterThan(0);
    expect(calls[0].options.killSignal).toBe("SIGKILL");
  });

  it("does not look up again once the PID is known", async () => {
    await post("SessionStart", { session_id: SESSION_A });
    await tick();
    calls[0].cb(null, "4242\n");
    for (const event of ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]) {
      await post(event, { session_id: SESSION_A });
    }
    await tick();
    expect(calls).toHaveLength(1);
    expect(manager.getSessionPid(SESSION_A)).toBe(4242);
  });

  it("allows one lookup in flight per session during a burst", async () => {
    await Promise.all(
      ["SessionStart", "PreToolUse", "PostToolUse", "PreToolUse", "PostToolUse"].map((e) => post(e, { session_id: SESSION_A })),
    );
    await tick();
    expect(calls).toHaveLength(1);
  });

  it("looks up each session independently", async () => {
    await post("PreToolUse", { session_id: SESSION_A });
    await post("PreToolUse", { session_id: SESSION_B });
    await tick();
    expect(calls).toHaveLength(2);
    calls[0].cb(null, "111\n");
    calls[1].cb(null, "222\n");
    expect(manager.getSessionPid(SESSION_A)).toBe(111);
    expect(manager.getSessionPid(SESSION_B)).toBe(222);
  });

  it("retries on the next event after a failed or timed-out lookup", async () => {
    await post("PreToolUse", { session_id: SESSION_A });
    await tick();
    calls[0].cb(Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL" }), "");
    expect(manager.getSessionPid(SESSION_A)).toBeNull();

    await post("PostToolUse", { session_id: SESSION_A });
    await tick();
    expect(calls).toHaveLength(2);
    calls[1].cb(null, "4242\n");
    expect(manager.getSessionPid(SESSION_A)).toBe(4242);
  });

  it("retries after a lookup that finds no PID", async () => {
    await post("PreToolUse", { session_id: SESSION_A });
    await tick();
    calls[0].cb(null, "");
    await post("PostToolUse", { session_id: SESSION_A });
    await tick();
    expect(calls).toHaveLength(2);
  });

  it("re-resolves on SessionStart even when the PID is known", async () => {
    await post("PreToolUse", { session_id: SESSION_A });
    await tick();
    calls[0].cb(null, "111\n");
    await post("SessionStart", { session_id: SESSION_A });
    await tick();
    expect(calls).toHaveLength(2);
    calls[1].cb(null, "222\n");
    expect(manager.getSessionPid(SESSION_A)).toBe(222);
  });

  it("skips its own PID in lsof output", async () => {
    await post("PreToolUse", { session_id: SESSION_A });
    await tick();
    calls[0].cb(null, `${process.pid}\n4242\n`);
    expect(manager.getSessionPid(SESSION_A)).toBe(4242);
  });

  it("does not wait on the lookup to respond", async () => {
    const res = await post("PreToolUse", { session_id: SESSION_A });
    expect(res.status).toBe(200);
    await tick();
    expect(calls).toHaveLength(1); // still pending, never called back
  });

  it("does not look up without a session_id or after SessionEnd", async () => {
    await post("PreToolUse", {});
    await post("SessionEnd", { session_id: SESSION_A });
    await tick();
    expect(calls).toHaveLength(0);
  });

  it("applies the same rules to PermissionRequest", async () => {
    await post("PreToolUse", { session_id: SESSION_A });
    await tick();
    calls[0].cb(null, "4242\n");

    const pending = post("PermissionRequest", { session_id: SESSION_A, tool_name: "Bash" });
    await vi.waitFor(() => expect(manager.activeSession?.pendingPermission).toBeTruthy());
    expect(calls).toHaveLength(1);
    manager.resolvePermission(SESSION_A, true);
    expect((await pending).status).toBe(200);
  });
});
