export function detailState(
  taskId: string | null,
  detail: { task: { id: string }; diffError?: string } | null,
  failedId: string | null
) {
  const current = detail?.task.id === taskId ? detail : null;
  const detailError = taskId !== null && failedId === taskId ? "This task could not be loaded." : null;
  const diffError = current?.diffError ?? null;
  return {
    loading: taskId !== null && !current && !detailError,
    detailError,
    diffError,
    ready: current !== null && detailError === null && diffError === null
  };
}
