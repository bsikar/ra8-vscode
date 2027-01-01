/**
 * Tracks negotiated DAP capabilities per session across the initial `initialize`
 * response, post-launch `capabilities` events (e.g., when `ra8_emulator dap --history N`
 * enables `supportsStepBack` and `supportsRestartRequest` after opening the target image),
 * and the `initialized` event (which finalizes omitted capabilities on legacy builds).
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

export const DAP_CAPABILITY_KEYS: ReadonlyArray<keyof DapCapabilities> = [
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

const EXTENDED_CAPABILITY_KEYS: ReadonlyArray<keyof DapCapabilities> = [
  "supportsDisassembleRequest",
  "supportsEvaluateForHovers",
  "supportsReadMemoryRequest",
  "supportsWriteMemoryRequest",
  "supportsDataBreakpoints",
  "supportsSetVariable",
];

const STEP_COMMANDS = new Set(["next", "stepIn", "stepOut", "stepBack"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function extractCapabilities(raw: unknown): DapCapabilities | null {
  if (!isRecord(raw)) return null;
  const out: DapCapabilities = {};
  let found = false;
  for (const key of DAP_CAPABILITY_KEYS) {
    const val = raw[key];
    if (typeof val === "boolean") {
      out[key] = val;
      found = true;
    }
  }
  return found ? out : null;
}

/**
 * Detect a DAP error response indicating that the connected `ra8_emulator` build
 * rejected omitted/statement stepping granularity (`UnsupportedGranularity`).
 */
export function parseUnsupportedGranularityResponse(message: unknown): { command: string } | null {
  if (!isRecord(message)) return null;
  if (message["type"] !== "response" || message["success"] !== false) return null;
  const command = message["command"];
  const text = message["message"];
  if (
    typeof command === "string" &&
    STEP_COMMANDS.has(command) &&
    typeof text === "string" &&
    /UnsupportedGranularity/i.test(text)
  ) {
    return { command };
  }
  return null;
}

export class DapCapabilityStore {
  private readonly bySession = new Map<string, DapCapabilities>();
  private readonly initializedSessions = new Set<string>();
  private readonly instructionOnlySessions = new Set<string>();

  public observeAdapterMessage(sessionId: string, message: unknown): DapCapabilities | null {
    if (!isRecord(message)) return null;
    if (parseUnsupportedGranularityResponse(message)) {
      this.instructionOnlySessions.add(sessionId);
      return null;
    }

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
    } else if (message["type"] === "event" && message["event"] === "initialized") {
      this.initializedSessions.add(sessionId);
      const existing = this.bySession.get(sessionId);
      if (existing) {
        const finalized: DapCapabilities = {};
        let changed = false;
        if (existing.supportsStepBack === undefined) {
          finalized.supportsStepBack = false;
          changed = true;
        }
        if (existing.supportsRestartRequest === undefined) {
          finalized.supportsRestartRequest = false;
          changed = true;
        }
        if (changed) {
          delta = finalized;
        }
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

  public hasCapability(sessionId: string, key: keyof DapCapabilities): boolean {
    return this.bySession.get(sessionId)?.[key] === true;
  }

  public supportsStepBack(sessionId: string): boolean {
    return this.hasCapability(sessionId, "supportsStepBack");
  }

  public supportsRestartRequest(sessionId: string): boolean {
    return this.hasCapability(sessionId, "supportsRestartRequest");
  }

  public supportsExtendedCapabilities(sessionId: string): boolean {
    const caps = this.bySession.get(sessionId);
    if (!caps) return false;
    return EXTENDED_CAPABILITY_KEYS.some((key) => caps[key] === true);
  }

  public isInitialized(sessionId: string): boolean {
    return this.initializedSessions.has(sessionId);
  }

  public isInstructionOnlyStepping(sessionId: string): boolean {
    return this.instructionOnlySessions.has(sessionId);
  }

  public markInstructionOnlyStepping(sessionId: string): void {
    this.instructionOnlySessions.add(sessionId);
  }

  public delete(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.initializedSessions.delete(sessionId);
    this.instructionOnlySessions.delete(sessionId);
  }

  public clear(): void {
    this.bySession.clear();
    this.initializedSessions.clear();
    this.instructionOnlySessions.clear();
  }
}
