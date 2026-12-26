---
name: test-first
description: Use when adding a feature or changing behavior that can be checked by an automated test.
---

# Test first

Write the check before the code, so the test describes what the code must do and not what it happens to do.

## Prepare

Find how this project runs tests and where similar tests live. Run the nearby tests once, so you know whether anything already fails. Split the request into small behaviors, each one stated as input and expected result. Include the edge cases: empty, missing, too large, repeated, and the error path.

## The cycle

Take one behavior at a time.

1. **Fail.** Write one test with a name that says what should happen. Call the code the way a real caller would. Run it. Confirm that it fails because the behavior is missing, not because of a typo, a bad import or broken setup. If it passes right away, the behavior already exists or the test checks nothing. Find out which.

2. **Pass.** Write the least code that makes this test pass. Skip options, layers and settings that no test asks for. Run the test again and the ones around it.

3. **Simplify.** With everything green, remove duplication, improve names and delete code that this change added or replaced and that is no longer needed. Add no behavior here. Run the tests after the cleanup.

Then pick the next behavior and repeat.

## Good tests

- Check results and visible effects, not private details or the order of internal calls.
- Prefer real objects and temporary files or databases. Replace only what is slow, random or outside your control, such as the network or the clock.
- Keep each test independent, so it can run alone and in any order.
- Make the expected value a literal you worked out yourself. Do not compute it with the same logic you are testing.

## Do not

Do not weaken, skip or delete a failing test to get a green run. If a test is wrong, explain why before changing it. Do not add test-only methods or flags to production code.

If you already wrote code without a test, write the test, then break the code briefly to see the test fail, and restore the code you broke.

## Finish

Run the full relevant test set and the type check or build. Report which behaviors are covered, the commands you ran, their results, and anything you could not test.
