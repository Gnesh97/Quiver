import type { AdapterCapabilities, ClassifiedError, ErrorRules, EventType } from "./schemas.js";

export interface AdapterRunInput {
  cwd: string;
  prompt: string;
  settingsFile?: string;
}

export interface AdapterResumeInput {
  cwd: string;
  sessionId: string;
  prompt: string;
  settingsFile?: string;
}

export interface AdapterCommand {
  command: string;
  args: string[];
  cwd: string;
}

export interface AdapterHealthResult {
  ok: boolean;
  version: string | null;
  error: string | null;
}

export interface ParsedAdapterEvent {
  type: EventType;
  summary: string;
  data: Record<string, unknown>;
  highSignal: boolean;
  externalSessionId?: string;
}

export interface AdapterContract {
  readonly id: string;
  readonly binary: string;
  readonly capabilities: AdapterCapabilities;
  buildCommand(input: AdapterRunInput): AdapterCommand;
  buildResumeCommand(input: AdapterResumeInput): AdapterCommand;
  parseLine(line: string, stream: "stdout" | "stderr"): ParsedAdapterEvent;
  healthCheck(binaryOverride?: string): Promise<AdapterHealthResult>;
  classifyError(text: string, rules: ErrorRules): ClassifiedError;
}
