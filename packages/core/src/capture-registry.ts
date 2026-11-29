import type { CaptureMethod, Event } from "./schema.js";

/** Compatibility registry for legacy events that predate session_ref.capture_method. */
export const captureMethodRegistry = new Map<string, CaptureMethod>([
  ["agent:claude-code", "hook"],
  ["human:manual", "manual"],
  ["agent:doubao", "extension"],
  ["agent:chatgpt", "extension"],
]);

export function registerCaptureMethod(kind: string, name: string, method: CaptureMethod): void {
  captureMethodRegistry.set(`${kind}:${name}`, method);
}

export function resolveCaptureMethod(event: Event): CaptureMethod {
  return event.session_ref?.capture_method
    ?? captureMethodRegistry.get(`${event.actor.kind}:${event.actor.name}`)
    ?? "import";
}
