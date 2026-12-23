import type { AdapterCapabilities, EventType } from "./schemas.js";

export interface AdapterRunInput {
  cwd: string;
  prompt: string;
}

export interface AdapterCommand {
  command: string;
  args: string[];
  cwd: string;
}

export interface ParsedAdapterEvent {
  type: EventType;
  summary: string;
  data: Record<string, unknown>;
  highSignal: boolean;
}

export interface AdapterContract {
  readonly id: string;
  readonly binary: string;
  readonly capabilities: AdapterCapabilities;
  buildCommand(input: AdapterRunInput): AdapterCommand;
  parseLine(line: string, stream: "stdout" | "stderr"): ParsedAdapterEvent;
}
