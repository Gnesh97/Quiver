import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { AcpProjectConfigSchema, type AcpProjectConfig } from "@acp/shared";

export function loadAcpConfig(repoPath: string): AcpProjectConfig | null {
  const filePath = path.join(repoPath, ".acp.yaml");
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  return AcpProjectConfigSchema.parse(parse(raw) as unknown);
}
