{% if kind == "merge-failed" %}
Merge failed: {{message}}{% if captureError %}; patch capture failed: {{captureError}}{% endif %}.
{% if rescueBranch %}
The agent's commits are preserved on branch {{rescueBranch}} — merge or cherry-pick it manually.
<<<<<<< HEAD
{% endif %}
{% if retainedDir %}
=======
{{/if}}
{{#if retainedDir}}
{{#if external}}
The isolation workspace was left in place at {{retainedDir}} — recover the changes from it, then remove it with the tool that created it.
{{else}}
>>>>>>> 482b7fa291a7c599d72be364e871fc0c7e8a55e6
Isolation workspace retained at {{retainedDir}} — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.
{% if sidecarMissing %}
Its mount metadata is missing, so unmount {{retainedDir}} manually before clearing.
<<<<<<< HEAD
{% endif %}
{% endif %}
{% elif kind == "patch-capture-failed" %}
=======
{{/if}}
{{/if}}
{{/if}}
{{/when}}
{{#when kind "==" "patch-capture-failed"}}
>>>>>>> 482b7fa291a7c599d72be364e871fc0c7e8a55e6
Patch capture failed: {{message}}.
{{#if retainedDir}}
{{#if external}}
The isolation workspace was left in place at {{retainedDir}} — recover the changes from it, then remove it with the tool that created it.
{{else}}
Isolation workspace retained at {{retainedDir}} — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.
{% if sidecarMissing %}
Its mount metadata is missing, so unmount {{retainedDir}} manually before clearing.
<<<<<<< HEAD
{% endif %}
{% elif kind == "nested-capture-failed" %}
=======
{{/if}}
{{/if}}
{{/if}}
{{/when}}
{{#when kind "==" "nested-capture-failed"}}
>>>>>>> 482b7fa291a7c599d72be364e871fc0c7e8a55e6
Nested patch capture failed: {{message}}.
{{#if retainedDir}}
{{#if external}}
The isolation workspace was left in place at {{retainedDir}} — recover the changes from it, then remove it with the tool that created it.
{{else}}
Isolation workspace retained at {{retainedDir}} — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.
{% if sidecarMissing %}
Its mount metadata is missing, so unmount {{retainedDir}} manually before clearing.
<<<<<<< HEAD
{% endif %}
{% endif %}
=======
{{/if}}
{{/if}}
{{/if}}
{{/when}}
>>>>>>> 482b7fa291a7c599d72be364e871fc0c7e8a55e6
