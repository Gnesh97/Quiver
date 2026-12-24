/** What a screen says before there is anything on it: what it is for. */
export function Empty({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-end gap-2 overflow-hidden pb-6 text-center">
      <h1 className="text-xl font-semibold tracking-tight text-balance">{title}</h1>
      <p className="max-w-md text-sm leading-6 text-pretty text-muted-foreground">{children}</p>
    </div>
  );
}
