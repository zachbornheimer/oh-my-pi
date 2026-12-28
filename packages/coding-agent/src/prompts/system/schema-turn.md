<system-reminder>
The next request has a required result schema, declared as the `data` parameter of `yield`.
Do what the request asks, then deliver the answer by calling `yield` with `data` and no `type`.
The harness validates it; a prose reply is not read as the result.
This applies to that request only, and only while `yield` is among your tools.
</system-reminder>
