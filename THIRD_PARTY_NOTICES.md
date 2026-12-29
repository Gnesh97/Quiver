# Third-party notices

Quiver adapts the following utilities from `t3code` under the MIT License.

| Quiver file | Upstream MIT source | Adaptation |
| --- | --- | --- |
| `packages/core/src/process-tree.ts` | `ClaudeHome.ts`, `windowsSystem.ts` | Host environment variable exclusions and absolute Windows System32 paths |
| `apps/desktop/src/renderer/lib/markdown-stream-blocks.ts` | `markdownStreamBlocks.ts` | Streaming Markdown block splitter and checkpoint cache |
| `apps/desktop/src/renderer/lib/markdown-windows-paths.ts` | `markdownWindowsPaths.ts`, `path.ts`, `markdownLinks.ts` | Backslash preservation in Windows drive and UNC paths |
| `apps/desktop/src/renderer/lib/time.ts` | `messageTimestamp.ts`, `orchestrationTiming.ts` | Message timestamp and rounded duration formatting |
| `apps/desktop/src/renderer/lib/live-clock.ts` | `visibleClock.ts`, `tickTextContent.ts` | Visibility-aware clock and DOM-ref ticker |
| `apps/desktop/src/renderer/lib/approval-text.ts` | `threadRequests.ts`, `ApprovalText.tsx` | Safe approval text rendering with named invisible/bidi characters and middle truncation |
| `apps/desktop/src/renderer/lib/changed-file-kind.ts` | `packages/shared/src/changedFileKind.ts` | Changed-file classification and line-count summaries |
| `apps/desktop/src/renderer/lib/diff-collapse.ts` | `apps/web/src/lib/diffCollapse.ts` | Bulk fold toggles and defaults for newly seen files |
| `apps/desktop/src/renderer/lib/diff-model.ts` | `apps/web/src/lib/diffFileContents.ts` | Whitespace-insensitive hunk verification against file contents |

## t3code license

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
