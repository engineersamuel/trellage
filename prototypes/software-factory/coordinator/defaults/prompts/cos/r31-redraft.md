+++
inputs = ["target", "current", "failures", "max_lines", "max_chars"]
+++
Holistically redraft the factory prompt `{{target}}` to prevent the concrete failures listed below.

Rules:
- Rewrite the existing guidance cleanly. Do NOT append a "Lessons learned" list.
- Merge overlapping rules and remove stale or redundant instructions.
- Keep the final prompt body at or below {{max_lines}} lines and {{max_chars}} characters.
- Preserve all required template placeholders from the current prompt.

Current prompt (`{{target}}`):
```
{{current}}
```

Concrete failures observed since the last review:
{{failures}}

Return only the rewritten prompt body (without frontmatter).
