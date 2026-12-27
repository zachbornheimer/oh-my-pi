<system-injection>
The provider interrupted an unfinished malformed function call. That unfinished call did not execute. Earlier calls and their recorded results remain valid: do not repeat completed calls or restart pending jobs; await their existing handles. Function calls written as text (code fences, `call:default_api:…`, `print(default_api.…)`, tool_code blocks) are NOT calls.
Continue only the unfinished work. If a call still needs to run, use the native function-calling interface with arguments as a JSON object matching the tool schema. No prose or transcription of the call.
Attempt #{{retryCount}}/{{maxRetries}}
</system-injection>
