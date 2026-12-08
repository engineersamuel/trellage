+++
order = 2.5
best_for = ["A proposed solution or feature request where the real problem may be solved better another way", "Design choices before a plan: a new subsystem, cache, UI, workflow or integration", "The user asks to reframe a problem or find unconventional approaches"]
avoid_for = ["Concrete bug fixes, security flags or fixed protocol contracts (the skill only confirms the direct fix)", "Routine edits, formatting or settled architectures", "Requests that already name the files, behavior and checks"]
skills = ["move-37"]
skill_dirs = ["$factory"]
gate_tools = false
# Added to the worker task after "Use the move-37 skill.".
instructions = "Do not change tracked files and do not write code. Do not ask the user: when the task gives no problem, use the goal text. Report: the trap check, the real problem, the banned set, the kill log, the three moves with their cheap tests, and your recommendation. Then stop; the coordinator chooses the move."
+++
Step back from a proposed solution to the real problem (Move 37 skill): ban the obvious answers, search five structural axes, kill weak candidates, and report three moves (direct, upstream, Move 37) with failure modes, a cheap test each, and a recommendation. Read-only; it does not build anything.
