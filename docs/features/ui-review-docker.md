# UI review in Docker

## Overview

`compose.ui-review.yaml` starts the production image next to its own headless Chrome, so the mobile UI can be exercised and captured at real phone widths inside a container without touching the host's app store or its debug Chrome.

## Usage

Build the image once, then start the stack from the repository root:

```bash
docker buildx build --builder mouaif-capped --load -t mouaif-app:latest .
docker compose -f compose.ui-review.yaml up -d
```

The UI is then served on <http://127.0.0.1:5732/>, and the app reaches its container-local Chrome over `MOUAIF_CHROME_URL=http://127.0.0.1:9222`.

With the existing debug Chrome listening on `127.0.0.1:9222`, run the checks one at a time:

```bash
node scripts/test-ui-review-docker.js
node scripts/test-settings-consistency.mjs
node scripts/test-populated-ui.mjs
```

The populated check opens a temporary tab with a long conversation, saved tags, providers, prompts, actions, Git changes and artifacts. It checks mobile and desktop layouts without saving these examples to your projects. It uses the mounted example for file browsing and the container’s Chrome for Inspector.

Stop the stack when finished. This keeps the isolated review data for the next run:

```bash
docker compose -f compose.ui-review.yaml stop
```

## Visual comparison checklist

- Identify the existing screen with the closest interaction. Open it and the changed view in the rebuilt test app, using the same theme and viewport.
- Start at 360 px and repeat at 430 px. When equivalent controls differ, use the smaller existing style. Check the visible size and the touch area separately: the Chats add button has a 26 px face and a 44 px target. Test the edges as well as the center. Check option order, spacing, typography, colors, alignment, overflow and clipping.
- Compare complete rows with the earlier layout, including margins, gaps and wrapping. At default text size, a collapsed one-line chat tool row occupies about 20–22 px, a file-tag slot 156 px and an MCP permission pill 22 px. Keep tightly stacked rows at their original density. Extend tap areas into available space without covering neighboring actions. Let text wrap at larger sizes.
- Populate the view before judging it. Include long names, multiple entries, disabled and failed items, saved overrides and a no-results filter. Open drawers, details, confirmations and editors; the list alone cannot reveal their layout.
- Exercise selection, keyboard focus and applicable disabled or mixed states. Confirm a single action makes one change and survives reload.
- Record the reference screen, widths, intentional differences and any unverified states. A successful build or an overflow check alone does not establish visual consistency.

## What the stack gives you

- **The production image, not a dev server.** Both services run `mouaif-app:latest`, so what you review is the built UI the way a release ships it.
- **Its own state.** App settings, chats, and transcripts live in the `ui-review-data` volume, so a review session cannot read or overwrite the host's `~/.mouaif/store.sqlite`.
- **Its own browser.** The `chrome` service runs headless Chrome with the debugging port bound to loopback in a network namespace shared with the app. The host already uses `127.0.0.1:9222` for the dev inspector, so the two never collide and no host port is published for Chrome.
- **Read-only project.** `examples/docker-test-project/` is mounted at `/workspace/example`, so reviewing the UI leaves the repository fixture unchanged.
- **A small slice of the host.** The app is capped at 0.5 CPU and 384 MiB (Node heap 256 MiB) and Chrome at 0.5 CPU and 512 MiB, with swap capped at the same value, so a review cannot slow the machine down. Raise a cap from the environment: `MOUAIF_APP_CPUS`, `MOUAIF_APP_MEM`, `MOUAIF_APP_HEAP_MB`, `MOUAIF_CHROME_CPUS`, `MOUAIF_CHROME_MEM`.
- **An empty home for new roots.** `MOUAIF_ALLOW_ANY_ROOT=1` lets the in-container server register a project outside its default root, which is what an isolated review of a mounted fixture needs.

## Notes

- The published `5732` is the same default port the CLI uses, so stop a host-side `mouaif serve` before starting the stack, or the app container cannot bind it.
- Chrome's healthcheck polls `/json/version` before the app starts. The app healthcheck polls `/api/settings`, so `docker compose ... up --wait` waits for both services. Each check starts a Node process, so both poll every 2 s while starting and every 30 s once healthy.
- The app uses `network_mode: service:chrome` because Chrome binds CDP to loopback even with `--remote-debugging-address=0.0.0.0`. Port `5732` is published by the Chrome service for the shared namespace; port `9222` is never published.
- The image bakes in the source and the built UI, so the stack shows none of your changes until you rebuild it: run `docker buildx build --builder mouaif-capped --load -t mouaif-app:latest .` (one build at a time; the capped builder keeps it from starving the host), then `docker compose -f compose.ui-review.yaml up -d`, which recreates the containers on the new image. Reload the tab afterwards.
- Don't leave the stack running on a small host: when the review is done, run `docker compose -f compose.ui-review.yaml stop`. It keeps the data volume, so the next `up -d` starts where you left off.
- Build the image yourself first. The stack references `mouaif-app:latest` rather than a `build:` section, so a review reuses one image across runs instead of rebuilding per start.
