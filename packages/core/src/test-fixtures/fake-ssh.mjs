#!/usr/bin/env node
// Stands in for ssh in tests: whatever host git asks for, FAKE_SSH_REPO answers. No network.
import { spawn } from "node:child_process";

const service = /^git-(upload-pack|receive-pack) /.exec(process.argv.at(-1))?.[1];
if (!service) process.exit(1);
spawn("git", [service, process.env.FAKE_SSH_REPO], { stdio: "inherit" }).on("exit", (code) => process.exit(code ?? 1));
