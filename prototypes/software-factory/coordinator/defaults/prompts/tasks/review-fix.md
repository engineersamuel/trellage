+++
inputs = ["base", "findings", "earlier"]
+++
Fix these code review findings in `git diff {{base}}`.
{{findings}}

Findings that earlier reviews on this thread already reported (fixes for these did not hold or were not enough):
{{earlier}}

Do not repeat a fix that already failed. For each finding:
1. Fix it. Add or adjust a test where the finding is about behavior.
2. Name the class of bug. Make the test fail for any instance of that class, not only this one.
3. Search the whole codebase for other instances of the same class and fix them too, with tests.

Commit with fix: messages. In the last commit message, list each class and the other places you fixed or checked.
