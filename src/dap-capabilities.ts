/**
 * Tracks negotiated DAP capabilities per session across both the initial
 * `initialize` response and post-launch `capabilities` events (e.g., when
 * `ra8_emulator dap --history N` enables `supportsStepBack` and
 * `supportsRestartRequest` after opening the target image).
 */

export interface DapCapabilities {
  supportsConfigurationDoneRequest?: boolean;
  supportsInstructionBreakpoints?: boolean;
  supportsSteppingGranularity?: boolean;
  supportsDisassembleRequest?: boolean;
  supportsEvaluateForHovers?: boolean;
  supportsReadMemoryRequest?: boolean;
  supportsWriteMemoryRequest?: boolean;
  supportsDataBreakpoints?: boolean;
  supportsSetVariable?: boolean;
  supportsStepBack?: boolean;
  supportsRestartRequest?: boolean;
}

const CAPABILITY_KEYS: ReadonlyArray<keyof DapCapabilities> = [
  "supportsConfigurationDoneRequest",
  "supportsInstructionBreakpoints",
  "supportsSteppingGranularity",
  "supportsDisassembleRequest",
  "supportsEvaluateForHovers",
  "supportsReadMemoryRequest",
  "supportsWriteMemoryRequest",
  "supportsDataBreakpoints",
  "supportsSetVariable",
  "supportsStepBack",
  "supportsRestartRequest",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function extractCapabilities(raw: unknown): DapCapabilities | null {
  if (!isRecord(raw)) return null;
  const out: DapCapabilities = {};
  let found = false;
  for (const key of CAPABILITY_KEYS) {
    const val = raw[key];
    if (typeof val === "boolean") {
      out[key] = val;
      found = true;
    }
  }
  return found ? out : null;
}

export class DapCapabilityStore {
  private readonly bySession = new Map<string, DapCapabilities>();

  public observeAdapterMessage(sessionId: string, message: unknown): DapCapabilities | null {
    if (!isRecord(message)) return null;
    let delta: DapCapabilities | null = null;
    if (
      message["type"] === "response" &&
      message["command"] === "initialize" &&
      message["success"] === true
    ) {
      delta = extractCapabilities(message["body"]);
    } else if (message["type"] === "event" && message["event"] === "capabilities") {
      const body = message["body"];
      if (isRecord(body)) {
        delta = extractCapabilities(body["capabilities"]);
      }
    }
    if (!delta) return null;
    const merged: DapCapabilities = { ...(this.bySession.get(sessionId) ?? {}), ...delta };
    this.bySession.set(sessionId, merged);
    return merged;
  }

  public get(sessionId: string): DapCapabilities | undefined {
    return this.bySession.get(sessionId);
  }

  public supportsStepBack(sessionId: string): boolean {
    return this.bySession.get(sessionId)?.supportsStepBack === true;
  }

  public delete(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  public clear(): void {
    this.bySession.clear();
  }
}
