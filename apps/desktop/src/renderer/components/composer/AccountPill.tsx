import type { ProviderState } from "@acp/shared";
import { ComposerSelect } from "./Composer";

/** Which account answers a chat. */
export function AccountPill({ value, providers, disabled, onChange }: {
  value: string | null; providers: ProviderState[]; disabled: boolean; onChange: (membershipId: string) => void;
}) {
  return (
    <ComposerSelect label="Account that answers" value={value ?? ""} disabled={disabled} onChange={onChange}>
      {!value && <option value="" disabled>Automatic account</option>}
      {providers.map((p) => <option key={p.membershipId} value={p.membershipId}>{p.label}</option>)}
    </ComposerSelect>
  );
}
