import { expect, it } from "vitest";
import { detailState } from "./detail-state";

const none = { detailError: null, diffError: null };
const detail = { task: { id: "t" } };

it("waits for the selected task's detail", () => {
  expect(detailState("t", null, null)).toEqual({ ...none, loading: true, ready: false });
  expect(detailState("t2", { task: { id: "t1" } }, null)).toEqual({ ...none, loading: true, ready: false });
  expect(detailState(null, detail, null)).toEqual({ ...none, loading: false, ready: false });
});

it("blocks actions after a failed load even with cached detail", () => {
  const failed = { ...none, loading: false, detailError: "This task could not be loaded.", ready: false };
  expect(detailState("t", null, "t")).toEqual(failed);
  expect(detailState("t", detail, "t")).toEqual(failed);
});

it("blocks actions for a diff error and accepts older responses without diffError", () => {
  expect(detailState("t", { ...detail, diffError: "x" }, null)).toEqual({ ...none, loading: false, diffError: "x", ready: false });
  expect(detailState("t", detail, null)).toEqual({ ...none, loading: false, ready: true });
});
