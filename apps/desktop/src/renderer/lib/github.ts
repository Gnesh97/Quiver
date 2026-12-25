import { toast } from "sonner";

export function viewOnGithub(url: string): void {
  void window.acpBridge.openOnGithub(url).catch(() => toast.error("The link could not be opened", { description: url }));
}
