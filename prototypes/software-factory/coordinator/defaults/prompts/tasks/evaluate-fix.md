+++
inputs = ["failed", "contract", "earlier"]
+++
An independent evaluator ran the acceptance checks on this branch, and these criteria failed:
{{failed}}

The full contract (check and expected output per criterion):
{{contract}}

Earlier failures on this thread (fixes for these did not hold or were not enough):
{{earlier}}

Read the earlier failures before you choose a fix. Do not repeat a fix that already failed. When a criterion failed before, the cause is likely a class of bug, not one line.

For each failure:
1. Fix the code so the check gives its expected output.
2. Name the class of bug (for example "a retry after a timeout repeats a side effect"). Add a test that fails for any instance of that class, not only this one.
3. Search the whole codebase for other instances of the same class and fix them too, with tests.

Keep the change focused on these classes; commit with conventional messages. In the last commit message, list each class and the other places you fixed or checked.
