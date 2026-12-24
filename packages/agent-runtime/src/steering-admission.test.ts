import { describe, expect, it, vi } from "vitest";
import { SteeringAdmission } from "./steering-admission.js";

describe("SteeringAdmission", () => {
  it("invalidates each outstanding admission with its invocation identity", async () => {
    const admission = new SteeringAdmission();
    const host = { call: vi.fn(async () => ({ found: true })) };
    const first = admission.register("call-1");
    const second = admission.register("call-2");
    admission.invalidate(host as never, "session-1");
    await Promise.resolve();
    expect(host.call).toHaveBeenCalledTimes(2);
    expect(host.call).toHaveBeenCalledWith("tools.skipPending", {
      sessionId: "session-1", toolCallId: "call-1", admissionId: first,
    });
    expect(host.call).toHaveBeenCalledWith("tools.skipPending", {
      sessionId: "session-1", toolCallId: "call-2", admissionId: second,
    });
  });

  it("marks locally blocked calls so they are distinct from tool failures", () => {
    const admission = new SteeringAdmission();
    expect(admission.block("call-1")).toMatchObject({ block: true });
    expect(admission.finish("call-1")).toBe(true);
    expect(admission.finish("call-1")).toBe(false);
  });
});
