---
name: safe-refactor
description: Use when restructuring, renaming, moving or simplifying code without changing what it does.
---

# Safe refactor

Change the shape of the code while its behavior stays exactly the same.

## Set the boundary

Write down what you will restructure and why. Then write down what must not change: return values, error types and messages, side effects, their order, public names, file formats, database contents and command line options. Keep features and bug fixes out of this change. If you find a bug, note it and report it. Do not fix it on the way.

## Get a safety net

Run the existing tests and record the result, including any failures that were there before you started. Check that the tests really exercise the code you are about to move. Where they do not, add tests that capture current behavior, even behavior that looks odd. These tests must pass before the first edit.

## Find every user

Search the whole repository for the names you will touch. Include string references, configuration files, scripts, documentation, reflection and dynamic imports. A type check will not find all of these. If code outside the repository may depend on a name, keep the old one as a forwarding alias or ask first; if you cannot ask, stop and report.

## Move in small steps

Make one kind of change per step: rename, extract, inline, move or delete. After each step, run the type check and the focused tests. The code should work after every step. If something fails, undo only that step's edits; do not reset or check out whole files. Then try a smaller step instead of repairing several changes at once. When you commit, commit after each passing step, so any one of them can be reverted alone.

Do not rewrite a large block from memory. Move it first, confirm it still works, then improve it. Delete code only after a search shows nothing uses it.

## Keep it honest

Do not edit an assertion to match new output. A changed expectation means behavior changed. Stop and decide whether that is intended. Avoid new abstractions that have a single user, and avoid unrelated formatting.

## Finish

Run the full test suite and the build. Read the whole diff once, looking for lost error handling, changed defaults and reordered side effects. Report what moved, how you checked it, and any risk the tests cannot cover.
