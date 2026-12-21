# discover_tools

List every tool the current session can call, in one call.

```
discover_tools
```

## What it returns

One line per callable tool, sorted by name:

- `name [top-level] summary` — an enabled top-level tool.
- `name [device xd://] summary` — a tool the session presents as an `xd://` device, reached by dispatching it through that device rather than by its bare name.

Tools that are registered but neither active nor mounted are omitted; the list is what the session can actually call, not what it knows about. A session with no callable tools answers with a single sentence.

## When to use it

- At the start of work, instead of reading `xd://` schema files to learn the vocabulary.
- After a notice says tool availability changed, to see the full set rather than only the delta.

Each line carries the tool's own one-line summary; read the tool's `xd://<name>` docs for the full contract.
