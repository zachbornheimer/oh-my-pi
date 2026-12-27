<system-notice>
The user shared {% if (conversations | length) > 1 %}/btw side conversations{% else %}a /btw side conversation{% endif %} with this main chat. /btw is a separate side channel: a different assistant answered these questions outside this session's work and you did not take part. The user chose to share it here, so treat it as deliberate user input and take it into account.
</system-notice>
{% for conversation in conversations %}

<btw-conversation index="{{ loop.index }}">
{{ conversation }}
</btw-conversation>
{% endfor %}
