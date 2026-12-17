---
displayName: Nightly triage
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 3 * * *"
  - provider: github
    event: issue_created
    filter:
      labels:
        - bug
harness:
  reasoningLevel: null
---
Triage new bug reports and open issues.
