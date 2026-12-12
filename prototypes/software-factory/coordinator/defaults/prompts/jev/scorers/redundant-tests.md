+++
inputs = []
order = 1
scope = "worker"
self_improvement = true
skip_when_no_diff = true
applies_to_steps = ["implement", "verify", "debug", "ui"]
target_prompt = "tasks/implement-rules"
+++
Did the worker avoid adding redundant, tautological, or implementation-mirroring tests that do not guard distinct behavior?
