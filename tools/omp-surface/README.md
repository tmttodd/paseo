# OMP surface probe

A dependency-free contract probe for the OMP binary Paseo drives. It answers a
question CI currently cannot: **did a new OMP release change the handshake, CLI,
RPC commands, response shapes, or event stream that the Paseo provider relies
on?**

The probe starts a real `omp --mode rpc-ui` process, captures the `ready`
frame and the commands Paseo sends, and writes a value-free snapshot. A
separate diff compares two snapshots against the provider's actual seam and
fails on breaking changes.

## What is captured

- `omp.version`, platform, arch, binary SHA-256
- the `ready` handshake (protocol versions, frame limits, capability flags)
- CLI long flags from `omp --help`
- every probed command's `ok`/error status and a **shape** of its response
  (object keys and types), never response values
- the frame types observed during the probe
- model count and available-command count
- the negotiated transport version when v2 is advertised

Snapshots contain no model names, prompts, host paths, credentials, or message
content. Strings carry no length; arrays carry no length and no sampled items,
so a model switch, prompt edit, or empty list cannot masquerade as a wire
schema change. The snapshot format is `schemaVersion: 2`; a diff refuses two
different schema versions rather than misreading an old baseline.

## Usage

```sh
node tools/omp-surface/probe.mjs
node tools/omp-surface/provider-seams.mjs
node tools/omp-surface/diff.mjs \
  tools/omp-surface/surface/surface-19.3.0.json \
  tools/omp-surface/surface/surface-19.4.0.json
```

`probe.mjs` writes `tools/omp-surface/surface/surface-<version>.json` by
default. Useful options:

```sh
node tools/omp-surface/probe.mjs --omp /path/to/omp --profile my-profile
node tools/omp-surface/probe.mjs --no-negotiate
node tools/omp-surface/probe.mjs --out /tmp/surface.json
```

`provider-seams.mjs` scans
`packages/server/src/server/agent/providers/omp` and writes
`tools/omp-surface/provider-seams.json`: the commands the provider calls, the
wire events it understands, the CLI flags it passes, and its capability flags.
It is generated from source, not a hand-kept list.

`diff.mjs` classifies a change as **breaking** when a seam command disappears,
starts failing, or a top-level response field changes type; when a core seam
event disappears; when a provider CLI flag is removed; when a new frame-decoder
problem appears; or when the handshake stops advertising protocol v2 or
`supportsBashExcludeFromContext`. Added or removed top-level response keys, a
command Paseo does not call, or a frame-limit change is a warning, not a
breaking seam: OMP state fields are optional and can appear or disappear on a
fresh session. Model and available command counts are host state, reported
under Counts but never promoted to a warning. Nested objects are opaque, so a
model switch cannot be read as a schema break. `available_commands_update`,
`extension_ui_request`, and `notice` are ambient extension frames; if one is
observed once and absent later it is a warning, because installed host
extensions change without an OMP release.

Use `--fail-on-breaking` in CI. Use `--json` for a machine-readable report.

## Refreshing the baseline

The baseline snapshot is a review artifact, not an automatic update:

1. Run the probe against the new binary.
2. Inspect `diff.mjs` output against the previous baseline.
3. Run `npx oxfmt tools/omp-surface` before committing: the probe writes
   two-space JSON, and the repo's format gate may collapse it.
4. If every change is understood, commit the new snapshot in the same PR that
   bumps the pinned OMP version.

Do not overwrite a baseline to make a failing diff green. The diff is the
signal; the baseline is the contract.

## What this does not do

- It does not start a model turn. `prompt`, `compact`, `branch`, `handoff`, and
  `steer` are deliberately not invoked because they need a model and can mutate
  a session. `get_branch_messages` and host-tool registration are exercised as
  reads. This is a deliberate Phase 1 deviation from the report's branch/rewind
  probe; the ephemeral `--no-session` process would make it safe, but it is not
  needed to catch the release-breakage class this gate targets.
- It does not exercise an extension-UI request/response round trip. The probe
  records `extension_ui_request` frames but does not reply; a startup
  notification is not a fixture request. Add it with the branch probe when the
  gate needs the full extension seam.
- It does not prove the provider can parse every captured event. The provider
  still hard-fails unknown event types (`agent.ts`, `parseOmpRuntimeEvent`); a
  future phase can turn the captured event list into a tolerant dispatch test.
- It does not replace the live provider test. `OMP_LIVE=1 node --test
tools/omp-surface/test/live.test.mjs` proves the probe itself works against
  the installed binary; the provider's own end-to-end test still proves the
  session path.

## First live probe findings (19.4.0)

The first run against OMP 19.4.0 recorded these for Phase 2:

- `set_thinking_level` makes OMP emit `thinking_level_changed`, but that event
  is absent from `provider-seams.json` and `OmpRuntimeEventSchema`. Paseo calls
  the command, so it receives an event its runtime schema does not model; it is
  a candidate for tolerant event dispatch.
- `get_entries` entries carry `runtime: { version: "19.4.0" }` in-band. That is
  a version source for the Phase 2 provider-version gate, without scraping
  `--version`.
- `get_session_lease`, `get_tree`, `get_entries`, `get_model_picker`,
  `get_available_thinking_levels`, and `set_event_filter` all answered on
  19.4.0. Paseo does not use them yet; the snapshot records their shapes.
- `get_entries` takes `cursor` (the `get_tree` leaf id), not `since`. The probe
  chains the two calls so the command is exercised rather than recorded as a
  payload error.

## Worktree setup

`npm ci --ignore-scripts` skips the repo's `patch-package` step, so app
dependency type errors can be spurious. Apply the patches before running
typecheck:

```sh
PATH="$PWD/node_modules/.bin:$PATH" node scripts/postinstall-patches.mjs
```

This is the difference between a red `npm run typecheck` and a green one in a
fresh worktree.

## Tests

```sh
node --test tools/omp-surface/test/
OMP_LIVE=1 node --test tools/omp-surface/test/live.test.mjs
```

The non-live tests cover the v2 frame decoder, shape redaction, seam extraction,
and diff classification. The live test is skipped unless `OMP_LIVE=1` so a
checkout without OMP installed stays green.

## Layout

```
tools/omp-surface/
  probe.mjs              # live probe -> surface snapshot
  provider-seams.mjs     # source scan -> provider seam baseline
  diff.mjs               # snapshot -> change report, breaking classification
  lib/frames.mjs         # v1 NDJSON + v2 chunked frame decoder, RPC client
  lib/shape.mjs          # value-free shape canonicalizer
  surface/               # committed snapshots, one per OMP version
  test/                  # unit tests + opt-in live test
```
