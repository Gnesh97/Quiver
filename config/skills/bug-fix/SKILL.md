---
name: bug-fix
description: Use when something behaves wrongly, a test fails unexpectedly, or a user reports a defect.
---

# Bug fix

Fix the cause of a defect, prove that it is fixed, and change nothing else.

## 1. Reproduce

Before editing any code, make the failure happen on demand. Note the exact input, command and environment, what you expected and what you saw. Read the whole error message and stack trace. If you cannot reproduce it, say so, list what you tried, and add logging or ask for the missing detail. Do not guess at a fix.

## 2. Find the root cause

Trace backwards from the symptom to the first place where a value or state is wrong. Check recent changes to that code. Write one sentence in the form "X happens because Y". If you cannot, keep looking. Test one idea at a time with a small experiment, and discard ideas the evidence does not support.

Look for other callers of the faulty code. A fix in the shared function is better than a patch in one caller, when every caller expects the same behavior.

## 3. Write a regression test

Add a test that fails for the reason you just described. Run it and read the failure. A test that passes before the fix proves nothing. Use the project's own test tools and naming style. If an automated test is truly impossible, record the manual steps instead and explain why.

## 4. Make the smallest fix

Change only what the root cause requires. Do not rename, reformat or tidy nearby code in the same change. Do not hide the symptom with a broad catch, a retry, a longer timeout or a special case for the reported input. If the right fix is large or changes public behavior, describe the options and ask first; if you cannot ask, stop and report.

## 5. Verify

Run the new test, then the tests around the changed code, then the type check or build the project uses. Repeat the original reproduction steps. Remove temporary logging and scratch files that you added.

If two or three fixes in a row have failed, stop. Your explanation is probably wrong. Return to step 2 with what you learned.

## Report

State the root cause, the change, the test that covers it, and the commands you ran with their results. Mention related problems you noticed but did not fix.
