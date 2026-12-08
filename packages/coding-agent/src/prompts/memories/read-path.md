# Memory Guidance

Root: memory://root
Rules:
<<<<<<< HEAD
{% if memory_summary %}
=======
{{#if memory_summary}}

>>>>>>> 482b7fa291a7c599d72be364e871fc0c7e8a55e6
- Read `memory://root/memory_summary.md` first.
- If needed, inspect `memory://root/MEMORY.md` and `memory://root/skills/<name>/SKILL.md`.
{% endif %}
- Memory: heuristics/process context; current repo files, runtime output, user instruction: factual state/final decisions.
- Memory changes plan → cite artifact path (e.g. `memory://root/skills/<name>/SKILL.md`) and current-repo evidence.
- Memory disagreement with repo state/user instruction → stale; corrected behavior, then update/regenerate memory artifacts.
- Confidence only after repository verification; memory alone NEVER sufficient proof.
{% if memory_summary %}
Memory summary:
{{memory_summary}}
<<<<<<< HEAD
{% endif %}
{% if learned %}
Learned lessons (`learn`-captured; durable but may be stale—verify against repo before relying):
=======
{{/if}}
{{#if learned}}
Learned lessons (`autolearn_learn`-captured; durable but may be stale—verify against repo before relying):
>>>>>>> 482b7fa291a7c599d72be364e871fc0c7e8a55e6
{{learned}}
{% endif %}
