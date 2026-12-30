import { Button } from "@/components/ui/button";

const SUGGESTIONS = ["Give me a tour of this project", "Find the riskiest part of the code", "Plan a small improvement"];

/** What a screen says before there is anything on it: what it is for, and what to do next. */
export function EmptyState({ title, children, companion, onSuggest }: {
  title: string;
  children: React.ReactNode;
  companion?: React.ReactNode;
  /** A new chat offers openers; choosing one only fills the composer. */
  onSuggest?: (text: string) => void;
}) {
  return (
    <div className="canvas-dot-grid flex min-h-0 flex-1 flex-col items-center justify-end gap-2 overflow-hidden rounded-xl pb-6 text-center">
      {companion}
      <h1 className="text-xl font-semibold tracking-tight text-balance">{title}</h1>
      <p className="max-w-md text-sm leading-6 text-pretty text-muted-foreground">{children}</p>
      {onSuggest && (
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          {SUGGESTIONS.map((text) => (
            <Button key={text} type="button" size="sm" variant="outline" className="h-auto max-w-full whitespace-normal py-1.5 text-center" onClick={() => onSuggest(text)}>
              {text}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
