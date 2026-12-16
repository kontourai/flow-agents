---
title: Open Factory Inspection
---

# Open Factory Inspection

`@kontourai/flow-agents/open-factory-inspection` reads an [Open Factory Spec 0.2.0](https://github.com/warpdotdev/open-factory-spec/blob/b1eb020dfc8de1c475c6bfdc8d2a9b6274370785/SPEC.md) project offline and returns a portable inventory of what it declares. A host such as Station can show a factory's workers, models, workflow, automations and requested access before anyone grants any of it.

Inspection is read-only. It does not run commands, resolve secrets, make network calls, fetch shared components, install anything or write files. Every result carries `executionApproval: "not-granted"`. A `complete` inspection describes the project; it does not authorize running it. [Open Factory Planning](open-factory-plan.md) checks a snapshot against explicit host capabilities and produces a bounded run plan; provider grants remain separate work.

The adapter lives in Flow Agents, not in Flow core, and depends only on Node built-ins and the `yaml` package.

## Use it

```ts
import { inspectOpenFactoryProject, inspectOpenFactoryFiles } from "@kontourai/flow-agents/open-factory-inspection";

// A directory on disk: pass the absolute path of the directory that contains factory.yaml.
const result = await inspectOpenFactoryProject("/abs/path/to/factory");

// Bytes the host already holds (from a Git object, an upload, an archive), keyed by Factory-relative POSIX path.
const same = await inspectOpenFactoryFiles({ "factory.yaml": factoryYaml, "workers/foreman/worker.md": foreman });

if (result.status !== "complete") {
  for (const diagnostic of result.diagnostics) console.log(diagnostic.severity, diagnostic.code, diagnostic.file, diagnostic.message, diagnostic.hint);
}
for (const worker of result.inventory?.workers ?? []) console.log(worker.name, worker.execution.selection);
```

Both functions resolve with a result for any project content, including hostile content. They reject only for caller errors: a relative root, an unknown or out-of-range limit, or a damaged package install whose pinned schemas are missing or altered. The two entry points produce the same result for the same files.

A host policy with an explicitly empty `allowedHosts` array carries `emptyAllowlist: true`. This preserves the distinction from an omitted allowlist when a denylist is present. The planner refuses the ambiguous form.

## Status and diagnostics

| `status` | Meaning | `inventory` |
| --- | --- | --- |
| `complete` | Every declared resource was read, validated and resolved locally. | Present |
| `incomplete` | Nothing invalid was found, but something is unresolved, unsupported or refused. | Present, with gaps; `null` if factory.yaml itself was refused |
| `invalid` | At least one rule of the pinned spec or schemas is violated. | Present when factory.yaml parsed, for diagnosis only |
| `unsupported` | `schemaVersion` is not `"0.2.0"`. Tools must select the schema for the declared version. | `null` |

Each diagnostic has a `severity` (`error` or `warning`), a stable `code`, a `message`, an actionable `hint`, and where known the `file`, JSON `pointer`, `line`, `column` and the `rule` (a SPEC.md section or pinned schema location). Only errors affect `status`. The `category` says what kind of problem it is:

| Category | Examples |
| --- | --- |
| `invalid` | Schema violations (`schema.*`), duplicate YAML keys, missing or unknown cross-file references (`reference.missing`, `blueprint.unknown-target`), more than one foreman, unreachable `end`, a stage prompt path that leaves the root |
| `unsupported` | Another spec version, and YAML outside the JSON-compatible subset: anchors, aliases, explicit tags, directives and complex keys |
| `unresolved` | Hosted shared components (`extends`, `warp/...` worker references) and anything that depends on them |
| `refused` | Symlinks, special files, unreadable entries, size and count limits, and checks that limits made unverifiable (`reference.unverified`) |

A refused file still establishes its path-derived identity, and checks that depended on unread content are reported as `reference.unverified` rather than as violations, so a hostile or truncated tree is never misreported as a valid one with missing pieces.

## What the inventory contains

- **Factory:** name, description, code forges and the names of `x-` extension keys.
- **Workers:** role, description, `extends` reference, `params`, `spawnableBy` mode, the Markdown body as a sha256 digest and byte count, the skills the worker sees after worker-scoped skills take precedence over Factory-wide skills (with the shadowed file), and effective execution settings.
- **Effective execution** for each worker and worker-targeted automation, following `workerDefaults` → worker → automation (SPEC §4): the model or harness selection with the source of each field, runner, secrets, MCP servers, required repositories (automation repositories are additive), network policy, and the ordered hook list (the worker's or `workerDefaults` hooks, then Factory hooks). Each setting is either `{ resolved: true, value, source }` or `{ resolved: false, reason }`. For example, a worker that extends a shared worker without overriding its model gets an unresolved selection.
- **Blueprint:** the entry transitions, stages in authored order, nested scopes, imported scopes, each stage's worker and whether it runs `inline` or as a `child-run`, inputs and outputs, gates in order, and edges in order. Conditions, gate prompts and outputs stay verbatim text and are never interpreted. Each scope reports its reachable stages and whether `end` is reachable. `handoffs` lists every child-run dispatch from a scope worker to a stage worker.
- **Automations:** target (worker, defaulted foreman or stage), triggers with filters and schedules, enabled state, effective execution, and the run prompt digest.
- **Runners, webhooks, scorers and benchmark suites:** their declared settings, scorer effective settings from `scorerDefaults` → scorer, label pass/fail classification, benchmark configurations, and tasks with parsed starting repository references.
- **Capabilities:** a host-facing summary of requested access: repositories and who requires them, secret names and who requests them (Factory, defaults, workers, automations, scorers, harness auth, runner registries, webhooks), MCP servers, hook sources, network policies, cloud identity federation, integrations, computer-use runners, inbound webhooks and triggers.
- **Rejected files:** layout files that exist but were kept out of the inventory because of an error.

The result holds names, references, prose and digests, never secret values. MCP environment variables and headers are reported by name only, and MCP URLs keep only scheme, host and path. Runner `setupCommands` and MCP `command`/`args` are reported verbatim because a host needs to show them; the inspector never runs them. Prompts and rubrics are reported as digests of their LF-normalized text, except inline stage prompts, which are part of the blueprint text.

## Supported subset

- **Version:** exactly `schemaVersion: "0.2.0"`. The schemas are vendored byte-for-byte from the upstream repository at revision `b1eb020dfc8de1c475c6bfdc8d2a9b6274370785` under `schemas/open-factory/0.2.0/`, with the upstream MIT `LICENSE` and a `PROVENANCE.json` recording each file's sha256. `OPEN_FACTORY_SPEC_PIN` exposes the same pin. The inspector verifies every digest before use and refuses an altered file.
- **Validation:** a small JSON Schema 2020-12 evaluator implements exactly the keywords the pinned schemas use. Loading a schema with any other keyword fails, so no constraint is silently dropped. The unit tests check its verdicts against Ajv's 2020-12 implementation on the same files.
- **Cross-file rules** from SPEC §4 and §5 that JSON Schema cannot express: codeForge requirements and repository matching, exactly one foreman, `spawnableBy` names and its ban alongside a blueprint, runner files, hook path forms, blueprint stage-name uniqueness, edge targets, `start.to` restrictions, `end` reachability in every scope, acyclic worker containment, the root foreman not staffed in nested scopes, the root worker being the foreman, prompt files inside the root, automation and scorer targets, unnamed schedules, scorer name uniqueness, empty rubrics, label pass/fail coverage, benchmark suite names, task files listed exactly once, configuration names and workers, and webhook delivery-ID headers.
- **YAML:** YAML 1.2 core schema, one document per file, duplicate keys rejected. Anchors, aliases, explicit tags, directives and non-finite numbers are refused rather than expanded or interpreted, so no file grows beyond its own bytes. Merge keys are not expanded: `<<` is an ordinary key, which core objects reject as unknown. Markdown files must open and close `---` frontmatter; CRLF and CR are normalized to LF and a leading byte-order mark is dropped.
- **Skills:** `skills/<name>/SKILL.md` and `workers/<worker>/skills/<name>/SKILL.md`. The frontmatter `name` and `description` are read; the Agent Skills format itself is not validated.

## Bounds

The walk lists only directories the spec's layout names and reads only the files it parses, plus stage prompt files the blueprint references. Use a stable checkout or snapshot. The inspector checks the root and each entry with `lstat`, rejects symlinks and special files, and checks the opened file identity again. It requests `O_NOFOLLOW` and `O_NONBLOCK` where available. These checks cannot prevent concurrent replacement of parent directories. For an actively changing tree, pass a trusted snapshot to `inspectOpenFactoryFiles`. Caller-supplied paths must be normalized relative POSIX paths.

| Limit | Default | Ceiling |
| --- | --- | --- |
| `maxEntries` (directory entries listed, or files supplied) | 5,000 | 50,000 |
| `maxFileBytes` | 1 MiB | 8 MiB |
| `maxTotalBytes` | 16 MiB | 128 MiB |
| `maxYamlNodes` (per document) | 50,000 | 500,000 |
| `maxYamlDepth` | 64 | 128 |
| `maxStages` | 500 | 5,000 |
| `maxScopeDepth` | 16 | 64 |
| `maxDiagnostics` (kept; the rest are counted) | 500 | 5,000 |

Pass `{ limits: { ... } }` to lower a limit, or raise it up to its ceiling. Graph traversal visits each stage once per scope, so loops (which the spec permits) terminate.

## Limitations

- Shared components are never fetched. Anything a `warp/...` reference supplies is reported as unresolved, and checks against the expanded graph are left to a runtime that resolves it.
- Provider and event names, trigger filter keys, harness types, hook formats and model identifiers are runtime-defined; they are reported, not validated.
- Whether `workerDefaults` or a shared worker base wins for a field the local worker omits is not decided (see feedback below); such fields are reported as unresolved.
- `correctnessScorer.runner` is checked against `runners/` only as a warning because the spec does not say it must name a Factory runner.
- The credential-bearing header list for `deliveryIdHeader` is `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, `Api-Key`, `X-Auth-Token`, `X-Access-Token` and `X-Amz-Security-Token`; the spec names only the first and third as examples.
- Hard links cannot be distinguished from regular files and are read like any other file inside the root.
- A host that passes a root below symlinked parent directories (for example macOS `/tmp`) is trusted for that prefix; the root itself and entries below it are checked.

## Upstream feedback

These gaps prevent two tools from agreeing on what a project means. They are framed as proposals for the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) repository.

1. **Harness cascade across types.** SPEC §4 says `harness` overrides merge field by field and `harness.type: null` inherits, and §5.2 says changing the type of an extended shared worker discards inherited harness settings. The spec does not say whether the same discard applies along `workerDefaults` → worker → automation. The inspector merges field by field and flags `mixesHarnessTypes` when a type change inherits a model, reasoning level or auth from a different harness. Proposal: state the rule for the cascade explicitly.
2. **Precedence of shared base and Factory defaults.** §5.2 says to "resolve the shared base before applying the local frontmatter and Factory defaults" but not whether `workerDefaults` can override a field the shared base sets. Proposal: give the precedence order for each inheritable field.
3. **Top-level `secrets` and `mcpServers`.** factory.yaml accepts both at the top level and under `workerDefaults`, but only the `workerDefaults` chain has stated inheritance. Proposal: say whether the top-level lists are an allowlist, a pool, or inherited by runs.
4. **Credential-bearing headers.** §5.6 gives "such as Authorization or Cookie". Proposal: publish the normative list so validators agree.
5. **Repository codeForge with no `codeForges`.** §5.1 covers one and several forges but not an absent list. Proposal: say whether `codeForge` is then required, optional or meaningless.
6. **Hook `path` form without `repository`.** "Absolute for the runner's OS" depends on a runner that may be resolved per run. Proposal: say whether validation must happen per effective runner or may accept any absolute form.
7. **Unicode and case in names.** Path-derived identities and stage names have no normalization or case rule, so two tools can disagree on collisions across file systems. Proposal: require exact byte comparison, or name a normalization form.
8. **Schema conformance tests.** A published corpus of valid and invalid projects, including cross-file cases, would let tools prove agreement instead of comparing readings of the prose.
