---
name: security-pass
description: Use when reviewing changes that handle input, access control, secrets, queries, commands or files.
---

# Security pass

Look for ways the code can be made to do something it should not. Review first, and edit only if you were asked to fix things.

## Scope

List the files under review and the entry points they expose: requests, command arguments, files, messages, environment variables and tool output. For each one, say who controls the data and follow it to where it is used.

## Checks

**Input.** Is it validated for type, length, range and allowed values on the trusted side? What happens with empty, huge or malformed data?

**Authorization.** Does every operation check who is calling and whether they may act on this particular record? Try changing an identifier to someone else's. Is the default to deny?

**Secrets.** Are keys, tokens or passwords written into code, logs, error messages, URLs, test data or version control? Are secrets compared and stored safely?

**Injection.** Is data ever joined into a database query, shell command, HTML page, template or code that gets evaluated? Require parameters, argument lists and proper escaping.

**Paths and links.** Can a name contain "..", an absolute path, a drive letter or a symbolic link that escapes the allowed folder? Resolve the real path before checking it.

**Other.** Outgoing requests to caller-chosen addresses, unsafe deserialization, missing size or time limits, weak randomness, and new dependencies.

## Evidence

Report only what you can point to. For each finding give:

- file and line number
- what an attacker sends or does
- what happens as a result
- severity: high, medium or low
- the smallest fix

Separate confirmed problems from suspicions you could not verify, and say what would settle each suspicion. Never prove a problem against a live system or with real user data. Do not copy a discovered secret into your report; name its location and advise rotating it.

## Finish

If you found nothing, list what you checked and what you did not, instead of declaring the code secure.
