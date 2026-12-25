# Transactional configuration reload

User request: “Can we implement this so in the future, this sort of change propogates immediately?” The motivating change moves `@slow` between gateway model routes without restarting a running session.

## Contract

- Observe config sources through their parent directories, including atomic replacement and dotfile sync; debounce changes for approximately 200 ms.
- Settings owns loading, validation, precedence, and adoption. File events and manual reload use the same transaction. Preserve project settings, overlays, CLI values, and session overrides.
- Reject an invalid candidate as a whole. Retain the previous valid config. Report the source, line where available, and error once per invalid content revision.
- In-flight requests and their retries keep their snapshot. Adopt next-request settings before the next request. An active `@role` follows its updated selector; a concrete model selection remains pinned.
- Classify settings as immediately live, next-request, or restart-required. Restart-required values stay unchanged in the active process and are reported honestly.
- Report one compact reload result, including a changed role selector when relevant. Do not print credentials or repeat notices for unchanged invalid contents.

## Ownership

`config/settings.ts` owns layered transactions and watcher lifecycle. `config/registry.ts` owns setting reload metadata. Session model controls own explicit role binding. Turn recovery owns a request's retry snapshot. SDK composition connects settings results, request-boundary flushing, model provenance, and session notices.

## Verification

`mise run test:config-reload` exercises invalid YAML, mixed invalid values, atomic replacement, precedence, notice deduplication, restart-required state, role-following and explicit model pinning, and stable retry ordering. `mise run test:config-reload-regression` exercises existing settings and request consumers.
