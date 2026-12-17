---
workerRole: implement
description: Implements changes.
harness:
  type: example-harness
  model: example-model-code
  reasoningLevel: high
  auth:
    source: secret
    secretName: HARNESS_KEY
runner: linux-large
requiredRepos:
  - owner: example-org
    name: service
mcpServers:
  build-tools:
    command: npx
    args:
      - example-build-mcp
    env:
      BUILD_MODE: sentinel-env-value
networkPolicy: {}
---
Write small, tested changes.
