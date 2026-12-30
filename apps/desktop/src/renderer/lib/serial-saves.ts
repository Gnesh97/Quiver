/** Saves made one after another, so that a quick second choice is not sent against a stale revision. */
export function serialSaves() {
  let tail: Promise<unknown> = Promise.resolve();
  const revisions = new Map<string, number>();
  return {
    /** `save` gets the revision the last save for this id returned, and returns the new one. */
    run(id: string, save: (revision: number | undefined) => Promise<number | undefined>): Promise<void> {
      const result = tail.then(async () => {
        const next = await save(revisions.get(id));
        if (next !== undefined) revisions.set(id, next);
      });
      tail = result.catch(() => {});
      return result;
    },
    /** Resolves when everything queued so far has been saved or has failed. */
    idle: () => tail
  };
}
