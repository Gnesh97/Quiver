import type { TaskProfileId } from "./schemas.js";

export interface TaskProfilePreset {
  id: TaskProfileId;
  label: string;
  description: string;
  promptPrefix: string;
}

export const TASK_PROFILES: Record<TaskProfileId, TaskProfilePreset> = {
  quick_fix: {
    id: "quick_fix",
    label: "Quick Fix",
    description: "Minimal targeted edit with focused test check.",
    promptPrefix: "Apply the smallest targeted fix for this issue and run the relevant test:\n\n"
  },
  spec_feature: {
    id: "spec_feature",
    label: "Spec Feature",
    description: "Implement a defined feature matching existing contracts.",
    promptPrefix: "Implement this feature following repository conventions and verify with targeted tests:\n\n"
  },
  deep_debug: {
    id: "deep_debug",
    label: "Deep Debug",
    description: "Find root cause before editing, then fix and prove.",
    promptPrefix: "Identify the root cause with evidence before editing, apply the minimal fix, and verify:\n\n"
  },
  cross_review: {
    id: "cross_review",
    label: "Cross Review",
    description: "Audit current diff/code for bugs, security, and edge cases.",
    promptPrefix: "Do not edit files. Review the target code/diff for correctness bugs, security issues, and missing tests:\n\n"
  },
  report: {
    id: "report",
    label: "Report",
    description: "Read, analyze and answer. No file change needed.",
    promptPrefix: "Analyze and answer in your final message. Change files only if the task asks for it:\n\n"
  }
};
