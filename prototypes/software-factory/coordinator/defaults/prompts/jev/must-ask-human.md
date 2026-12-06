+++
inputs = ["escalationClass", "title", "summary"]
+++
An autonomous coding agent wants to pause and ask the human a question under class "{{escalationClass}}".
Title: {{title}}
Summary: {{summary}}

Only six classes truly require human intervention:
1. credentials (missing auth, secrets, API keys, external permissions)
2. spend (incurring meaningful cost or paid quota)
3. live_infra (merging, deploying, mutating production or external services)
4. irreversible (deleting data, force-pushing shared history, breaking external contracts)
5. product_decision (genuine user-facing product ambiguity not answerable from the repo, specs, or tests)
6. explicit_signoff (a task or workflow step explicitly requires human sign-off)

Does this request genuinely require interrupting the human under "{{escalationClass}}", rather than being an engineering or local workflow choice the agent should decide itself from the repository?
