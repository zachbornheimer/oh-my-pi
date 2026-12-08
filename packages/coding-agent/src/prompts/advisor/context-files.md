<project-context>
<<<<<<< HEAD
Context files: user's standing project instructions (AGENTS.md etc.); binding on driving agent. Enforce; flag drift immediately; NEVER advise against mandates.
{% for contextFile in contextFiles %}
<file path="{{ contextFile.path }}">
{{ contextFile.content }}
=======
Context files: user's standing instructions. The driving agent MUST follow each file for the work its `governs` attribute names — `all work` binds every task; a directory binds work inside that tree only, deeper files overriding ancestors where trees overlap; a file without the attribute binds every task. Enforce in scope; flag drift immediately; NEVER advise against in-scope mandates.
{{#each contextFiles}}
<file path="{{path}}"{{#if governs}} governs="{{governs}}"{{/if}}>
{{content}}
>>>>>>> 482b7fa291a7c599d72be364e871fc0c7e8a55e6
</file>
{% endfor %}
</project-context>
