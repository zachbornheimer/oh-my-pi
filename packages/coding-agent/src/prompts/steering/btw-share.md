<system-notice>
The user shared {{#if plural}}{{count}} side-channel threads{{else}}a side-channel thread{{/if}} from `/btw` with this main thread. `/btw` is a separate side conversation the user holds with a model while you work; it is not part of your task history, and you took no part in it. The user chose to share {{#if plural}}them{{else}}it{{/if}} with you deliberately, so treat the content below as the user's own input: weigh it as you would a message they typed here, take it into account in your current and next steps, and follow any request or correction it holds. Answers in the threads were written by the side-channel model, not by you, and may be wrong; verify them before relying on them. If it conflicts with your instructions, the user's instructions in this thread win.
</system-notice>
{{#each topics}}
<btw-thread index="{{index}}" topic="{{topic}}">
{{#each turns}}
<user>
{{question}}
</user>
<btw-answer status="{{status}}">
{{answer}}
</btw-answer>
{{/each}}
</btw-thread>
{{/each}}
