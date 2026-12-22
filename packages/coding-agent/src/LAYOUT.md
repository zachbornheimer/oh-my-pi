# Configuration reload ownership

config/registry.ts: setting definitions, validation contracts, and reload classification.
config/settings.ts: coherent layered configuration reads, validation, adoption, and config source watching.
session/model-controls.ts: model selection intent, role binding, and model reconciliation.
session/turn-recovery.ts: retry policy and fallback state for one request.
session/agent-session.ts: request admission and session lifetime.
sdk.ts: compose settings, session bindings, reload lifecycle, and notices.
main.ts: compose CLI settings and start the selected frontend.
