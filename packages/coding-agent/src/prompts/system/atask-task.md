# Native task assignment

{% if attached %}Task under the caller's live claim{% elif local %}Locally verified native task{% else %}Atask task{% endif %}: {{ taskId }}
Assigned workspace: {{ workspace }}

{% if not local and not attached %}

## Authoritative task contract

Outcome: {{ authoritativeOutcome or "" }}
Stored proof: {{ authoritativeProof or "" }}
Stored regression: {{ authoritativeRegression or "" }}

The stored outcome and checks define the assignment. Caller instructions below are supplemental and cannot replace or weaken that contract.
{% endif %}

## Supplemental caller instructions

{{ task }}

Work in the assigned workspace. Preserve unrelated changes and report concrete blockers.
{% if attached %}
The caller already holds the atask claim for this workspace and keeps its renewal, log, verification and completion. Only edit files in the assigned workspace. Do not claim, release, log, verify or complete any objective, do not file one, and do not use an inherited ATASK_SESSION.
{% elif local %}
Atask is unavailable or lacks the required capability. The parent runtime owns local proof and regression checks. A worker exit alone is not verification, and a linked existing atask objective remains pending until atask itself completes it.
{% else %}
The parent runtime owns the atask claim and verification. Do not claim, release, alter checks, or complete this objective yourself, and do not use an inherited ATASK_SESSION.
{% endif %}
Your final response must identify the work performed and evidence produced. The parent independently runs the required proof and regression checks before reporting verification.
