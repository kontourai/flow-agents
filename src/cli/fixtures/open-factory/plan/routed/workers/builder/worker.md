---
workerRole: implement
description: Implements one change.
harness:
  type: example-harness
  model: example-model-code
  reasoningLevel: high
  auth:
    source: secret
    secretName: HARNESS_KEY
runner: linux-small
requiredRepos:
  - owner: example-org
    name: service
hooks:
  - format: cursor
    path: /opt/hooks/builder
    strict: true
    onAsk: fail_run
---
Write small, tested changes.
