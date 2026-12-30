<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/flow-review.webp" alt="Ouro in spectacles inspecting a row of framed paintings of the same path at different sizes, one by night, while a robot walks the path with a clipboard" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# flow-review

[See it work](#see-it-work) · [Run it](#run-it) · [A flow](#a-flow) · [In CI](#in-ci) · [Releases](https://github.com/ourostack/flow-review/releases) · [More from Ouro](https://github.com/ourostack)

See what a person or an agent would see before you merge: flow-review plays your flows across browser engines, viewports, themes and reduced motion, measures every screen with fixed checks, and writes JSON findings with a small cropped picture of each failure. A repository declares its flows in `flows/`.

It runs locally and in CI. Agents judge only what measurement can't decide, from packets the run prepares, and every check is also a plain function another repository can use as its own conformance test.

## See it work

The repository carries a made-up bakery page, [`examples/lantern-bakery`](examples/lantern-bakery), with two honest bugs: a faint "Sold out" line, and a pickup note that hops down half a second after the basket opens. On a checkout of this repository, after `npm ci && npx playwright install --only-shell chromium`, one command runs it and writes `report/`:

```sh
node bin/flow-review.mjs run examples/lantern-bakery/order.flow.json --filmstrip
```

The run finds both, and each finding points at a picture. The faint line is reported at each step that sees it.

**The faint line.** The `contrast` check measured the "Sold out for today" text at 1.82:1 against the 4.5:1 it needs, and cropped the page with the culprit boxed in red:

![The bakery menu cropped by flow-review, with the faint "Sold out for today" line from the contrast finding](docs/images/finding-contrast.png)

**The hop.** `--filmstrip` captures the page frame by frame through the click that opens the basket, then for a second after it settles. Three frames from one run, left to right: before the click, the basket still settling in at +246 ms, and the page 700 ms after the basket finished sliding in, once the step had settled, where the note below the basket has dropped 44 px (marked in red). Times count from the filmstrip's first frame and shift a few tens of milliseconds from run to run. A single screenshot taken after the animation would have shown a tidy page.

<p>
<img src="docs/images/hop-1-before.png" width="280" alt="The bakery page before the click: the Ember rye row, then the note 'Collect at the blue door on Wick Lane.'">
<img src="docs/images/hop-2-sliding.png" width="280" alt="At +246 ms the basket has appeared above the note, still fading">
<img src="docs/images/hop-3-dropped.png" width="280" alt="700 ms after the basket settled, the note has dropped 44 px below where it was, marked with a dashed red line and a bracket">
</p>

The whole run is one [contact sheet of fourteen frames](docs/images/filmstrip-basket.webp).

The `post-settle-jump` finding names the container that moved, the 44 px, the frame and the fix, and crops the frame it happened in:

![The frame flow-review kept for the layout-jump finding, boxed in red](docs/images/finding-layout-jump.png)

## Run it

Node 22.18 or newer. From the product repository:

```sh
npm install --save-dev --allow-git=root github:ourostack/flow-review#semver:0.x && npx playwright install --only-shell chromium
npx flow-review run                  # flows/**/*.flow.{ts,json}
npx flow-review run 'flows/site/*.flow.ts' --only axe,contrast --fail-on none
```

`semver:0.x` installs the newest 0.x release, and `package-lock.json` keeps that exact commit until you run `npm update @ourostack/flow-review`. npm 12 installs from GitHub only when told to: put `allow-git=root` in the repository's `.npmrc`, so `npm ci` works there too. In CI, use the action instead ([In CI](#in-ci)): it installs everything itself.

| Command | Does |
| --- | --- |
| `run [globs] --out report --shard k/n --engine <engines> --fail-on any\|none\|<checks> --only <checks> --times <file> --workers n` | Runs flows on each engine ([Engines](#engines)). Exit 1 when a check named by `--fail-on` (or the flow's own `failOn`) fails (default `any`). |
| `list [globs] --shard k/n --times <file>` | Prints how shards split the units, without running. |
| `merge <report dirs> --out report --flows <glob> --engine <engines> --coverage gated\|strict` | Combines shard reports. Exit 3 when a gated unit didn't run exactly once ([Coverage](#coverage-cancelled-shards-and-advisory-flows)). |
| `times <report dirs> --out flows/flow-review-times.json` | Records each unit's time, so the next run's shards balance by time. |
| `judge --merge <answer.json> --report report` | Validates judges' rubric answers and folds them into `report.json`. |
| `schema flow\|report\|finding\|rubric` | Prints a published JSON Schema. |
| `validate [globs]` | Loads and checks flow files. |

`FLOW_REVIEW_CHROMIUM` points at another Chromium build; `FLOW_REVIEW_CHANNEL=chrome` uses installed Chrome; `FLOW_REVIEW_WEBKIT` points at another WebKit build. `--evidence-max` caps the bytes of pictures a run keeps. Opt into frame-by-frame transition capture with `--filmstrip` ([Output](#output)).

`run --cells <texts>` keeps cells whose keys contain any of the comma-separated texts. Every text must be nonempty and match a cell on the selected engines; otherwise the run exits 2 and lists the available cells. Matching is checked before sharding, so a valid selection may still leave an empty shard.

Every flow glob you give must match at least one flow file; otherwise the command exits 2, names the ones that don't and lists the flows it found. A brace glob means any of its alternatives, so it passes when one of them matches and doesn't report the others: use `'flows/**/*.flow.{ts,json}'` for a project that may have only one of the two file types, and separate globs for names that must all be there. Quote globs, or your shell expands them first and may pass files that aren't flows. The same rule holds for the action's `flows` input and `merge --flows`.

`--fail-on` and `--only` require a check in every comma-separated part; an empty or unknown check exits 2 and lists the checks. Omit `--only` to run all checks, or use `--fail-on none` to report without failing on checks. The action's blank `only` input means all checks, but a blank `fail-on` is an error. `--engine` (with `FLOW_REVIEW_ENGINE` and the action's `engine`) and `parity run --only` refuse an empty or unknown part the same way, and list the engines or the spec's surfaces and capabilities.

An option that takes a value exits 2 when it is given twice, so neither value is dropped; `merge --flows` is the one that may repeat, once per glob. A blank `--base`, `parity run --baseline` or `--constrained` exits 2 too, instead of skipping the comparison or the profile you asked for.

**No visible browser outside CI.** Every browser flow-review launches is headless, so a run never shows a window, shows a Dock or taskbar icon, or takes focus on the machine someone is working on. A request for a visible browser (`--headed`, or `PWDEBUG` set for Playwright's inspector, which launches every browser headful) is allowed only where `CI=true`. Anywhere else the run is refused before anything starts: exit 2, with an error naming the setting. flow-review never falls back to a visible window. A `cdp` flow connects to a browser that is already running and launches none; whatever `app.start` runs is the app's own command. Your own tests can hold the same rule with `launchBrowser(chromium, options)`, which launches headless by default and throws outside CI on `headless: false`, `devtools`, `--headed`, `ignoreDefaultArgs` that drops `--headless`, or Playwright's inspector (`PWDEBUG`), or with `assertHeadless(options)`, which only checks the options.

## A flow

New to flows? [How to write a flow](docs/writing-a-flow.md) walks through a first flow and the mistakes that make runs flaky.

For per-frame motion checks that a loaded machine cannot flake, see [Deterministic 60 fps frames](docs/deterministic-frames.md).

`flows/site/read-plan.flow.ts`:

```ts
import { defineFlow } from "@ourostack/flow-review";

export default defineFlow({
  name: "Site: read the live plan",
  surface: "web",
  app: { start: "node site/server.mjs --port 5290", url: "http://127.0.0.1:5290/" },
  matrix: { viewports: ["390x844", "1440x900", "3840x2160"], themes: ["light", "dark"], reducedMotion: [true] },
  fixtures: { route: { "**/plan.json": "fixtures/plan.json", "**/plan-meta.json": { status: 404 } } },
  steps: [
    { goto: "/" },
    { waitFor: { role: "region", name: /Live plan/ } },
    { capture: { moment: "first screen" } },
    { act: { role: "button", name: "First item", verb: "click" }, expect: { role: "dialog" } },
    { capture: { moment: "item", region: { role: "dialog" } } },
    { tabTraverse: true },
    { goto: "/", route: { "**/plan.json": { status: 500 } }, state: "error" },
  ],
  checks: { thresholds: { deadSpace: 0.3 }, designSystem: { marker: "[data-ouro], [data-ouro-control]" } },
  rubric: ["craft"],
});
```

The flow file needs nothing installed: flow-review resolves `@ourostack/flow-review` itself. A `.flow.json` holds the same object (`"schema": "flow-review/0"`), checked by `flow-review schema flow`.

- **`surface`:** `web` launches `app.start` (a shell command, from the working directory) and waits for `app.ready` (default `app.url`) to answer. `cdp` attaches to a running browser, Electron app or WebView at `app.cdpUrl`. `agent-cli` runs commands and `agent-http` sends requests.
- **Steps, web and cdp:** `goto`, `act: { role, name, verb: click|press|type|hover|focus|hold|contextmenu|longpress|drag, key?, text? }`, `waitFor`, `capture: { moment, region? }`, `tabTraverse`, `setTheme`, `resize`, `scroll: { to: top|bottom } | { target, block?: start|center|end } | { wheel, times?, intervalMs?, target? }` (wheel: real wheel input, [Engines](#engines); `block` aligns the target to the start, center or end of its scroller, so a box taller than the view shows its top, and a second `block: end` step shows its bottom). Targets are found by role and accessible name first, `text` next, and a CSS `selector` last. Any step may carry `expect` (role, text, url, focus, count), `state` (`empty`, `error`, `loading`) and `route` (fixtures on top of the flow's own). A `goto`'s routes stay in force until the next `goto` or the end of the flow, so they answer what the page asks for just after it loads; any other step's last for that step only.
- **Holding a key:** `act: { verb: "hold", key, ms?, during?: [steps] }` presses `key` and keeps it down (on the target, focused first, when the act names one), waits `ms` (default 0), takes the `during` steps, then lets it go, whatever those steps did. A `capture` among them runs its checks on the page as it is while the key is down, and a `waitFor` there can wait for the held state to show. The hold's own `expect` is checked once the key is up, so it can say what comes back. Steps inside a hold are named after it (`compare.1-waitFor`, or `4-act.1-waitFor` for a hold without an `id`) unless they have an `id` or are a capture.

  ```ts
  { id: "compare", act: { verb: "hold", key: "\\", during: [
      { waitFor: { selector: "[data-comparing]" } },
      { capture: { moment: "held: your own style" } },
    ] }, expect: { text: "Showing the try." } },
  ```
- **Pointer gestures:** `act: { role, name, verb: "contextmenu" }` right-clicks the target's center, and `act: { role, name, verb: "longpress", ms? }` puts the pointer down on it, waits `ms` (default 500) and lifts it. `act: { role, name, verb: "drag", to, steps?, during?: [steps] }` puts the pointer down on the target's center and moves it in `steps` (default 8) to `to`: another target (`{ role, name, at?: "top" | "center" | "bottom" }`, a fifth of its height in from that edge, or its center) or an offset in px (`{ dx, dy }`). It takes the `during` steps with the pointer still down, as a hold does, so a `capture` there measures the page mid-drag, then lifts it, whatever those steps did; the drag's own `expect` is checked once it is up.

  ```ts
  { act: { role: "button", name: "Recent", verb: "drag", to: { role: "button", name: "Pinned", at: "top" }, during: [
      { capture: { moment: "mid-drag: Recent over Pinned" } },
    ] }, expect: { text: "Recent, Pinned" } },
  ```
- **Steps, agent:** `{ run: [argv] }`, `{ request: { method, path, body } }` or `{ harness: { path, body } }` (a call to a mock's control port, `app.controlUrl`). Run and request steps take `expect: { exit, status, jsonShape, fields, stdoutRules, stderrRules, text, maxMs, maxBytes }`.
  - `exit` is a code or a list of codes.
  - `jsonShape` is either a JSON Schema or a list of paths that must be present. A path can be `a.b`, `a[0]`, `a[-1]`, `a[].b` (every element), `a[subject~^Weekly].id` (the elements whose field matches) or `a.length`.
  - `fields` maps paths to a value, or to `{ re, oneOf, type, exists, gte, lte }`.
  - `stderrRules` is either `mustMatch`/`mustNotMatch` regexes or named rules: `empty`, `oneLine`, `namesFix` (`Fix: ` or one of `app.cliNames` followed by a word) and `noStack`.
  - `save: { name: path }` keeps a value for later steps' `{name}`, `fix` names the fix, and `known: "#123"` marks a known defect.
  - `app.cli` is the command every `run` follows, such as `["node", "${target}"]`. With `readOnly: true`, `app.stateProbe`'s output must stay the same.
  - A request step's `exit` is its HTTP status when `status` isn't given.
  - A flow's `known` may use another runner's check names, mapped in the config's `checkAliases` (`{ "reads-stay-reads": "readOnly", "stderr": "stderrRules" }`; a dotted name also matches by what comes before the dot).

  A product can type its agent flows with its own definitions and extra fields: `test/fixtures/ax/` runs a flow written against its own `define.ts`, unchanged, on a stand-in mock and CLI.
- **Matrix:** each engine × viewport × theme × reduced-motion combination is a cell (engines come from the run's `--engine`, less any the flow's `matrix.engines` leaves out: [Engines](#engines)). Themes come from `prefers-color-scheme`, or from the flow's own `themeSteps` (`matrix.themeVia: "steps"`), for an app with its own toggle.
- **Fixtures:** `fixtures.route` answers matching requests from a file, `json`, `body` or `status`, for the whole flow. A step's `route` adds to them: a `goto`'s until the next `goto` or the end of the flow, any other step's for that step only (a step inside a hold or the theme steps adds its own on top of the outer step's). The most specific scope answers first: the step's routes, then the `goto`'s, then the flow's, and within each the first pattern that matches. A step's route that no request matched before then is an `unusedRoute` finding, which is advisory: it never fails the run. Requests to other origins are aborted (`app.blockExternal: false` allows them), so runs don't depend on the network.
- **After a goto:** `app.readyAfterGoto` says what a `goto` waits for once the page has navigated: `"load"` (the default), `"domcontentloaded"`, `"networkidle"`, or a target such as `{ "selector": "#plan", "ms": 10000 }` (a `role` with its `name`, `text` or `selector`, and `ms`, default 15000; a longer `ms` lengthens the goto's step and cell limits to match). `networkidle` is opt-in. It waits up to 3 s and never comes while the page holds a stream open (live updates read through `fetch`, for example), so it would cost those 3 s on every goto. Whatever the choice, every goto, `waitFor`, act and capture then waits for fonts, the images on screen and running animations, plus two frames, so no layout shift is pending. A page that fills in after load (data it fetches) is caught by the flow's next `waitFor` or a declared `state`, or by a target here.
- **Time limits:** `timeouts: { cellMs, stepMs }`. A cell (one matrix cell, or an agent flow's one unit) may take `cellMs` (default 120000, or the flow's longest `waitFor.ms` or step `timeoutMs`, counting a hold's `ms` and the steps it holds the key for, and 30 s more when that is longer and no `cellMs` is set), counted once its app is up (`app.readyTimeoutMs` bounds the start). Past it, the engine stops the cell: it closes its page (a `cdp` browser is only disconnected), kills its running command, and stops its app when the app is the flow's own (`scope: "flow"`) or no longer answers its ready URL, so the next cell starts it afresh. A `timeout` finding names the step it was on, that step's target and the time, and the run goes on with the next cell, so a shard always finishes and writes its report. The log gets a line as each cell starts (`  <flow>#<cell>: starting`, before its app starts) and as it finishes (`  <flow>#<cell>: N s, N failing`), so if a job is cancelled while a cell hangs before its `cellMs` starts counting, the hung cell is the one with a `starting` line and no finish line. A step may take `stepMs` (default 60000): a `goto`, `act` or `waitFor` that hangs fails that step, naming its target in `selector`. An `act` or `scroll` whose target isn't on the page fails sooner: once the page has settled for 5 s (no element or visible words changing, no request under way other than an event stream, nothing visibly `aria-busy`), with the names of that role that are there: `No button named "Offer book". Buttons here: "Offer a book", "Help".` A page that never settles, such as one with a ticking clock, gets the whole `stepMs`, then the same names; one that is still but for a request left open (a long poll) gets 30 s, or half of `stepMs` when that is longer. For a control that comes later than 5 s on a page that shows no sign of it, put a `waitFor` before the `act`: it always waits its whole `ms` (default 15000). A `waitFor` with a longer `ms` gets that `ms` and 5 s more (a hold's `ms` likewise, for pressing the key; each step it holds the key for has its own limit), and an agent step's own `timeoutMs` wins. A flow's `timeouts` go over its config's.
- **What fails it:** `failOn` (`any`, `none` or a comma list of checks) takes the place of `--fail-on` for this flow. A flow failing on `none` is advisory ([Coverage](#coverage-cancelled-shards-and-advisory-flows)).

## Placeholders and the config file

A flow without its own `app` takes its surface's `app` and `vars` from the nearest `flow-review.config.json` above it (or `--config`). Many flows then share one mock and one way to run the CLI:

```json
{
  "schema": "flow-review-config/0",
  "surfaces": {
    "agent-cli": {
      "app": {
        "start": "node scripts/mock-server.mjs ${workdir}/daemon-home",
        "ready": "stdout-json",
        "guard": ["node", "scripts/check-mock.mjs", "${start.agent}"],
        "target": "bin/inbox.mjs",
        "cli": ["node", "${target}"],
        "env": { "INBOX_URL": "${start.agent}", "INBOX_AGENT": "${flow.agent:-flow-review}", "INBOX_HOME": "${workdir}/cli-home" },
        "controlUrl": "${start.control}",
        "stateProbe": ["log", "--json"],
        "help": ["--help"]
      },
      "vars": { "home": "${workdir}/cli-home" }
    }
  }
}
```

The placeholders are:

- `${target}`: the run's target.
- `${workdir}`: a scratch folder under `report/`, removed at the end.
- `${flow.<field>:-default}`: a field of the flow.
- `${start.<field>}`: a field of the JSON line the app prints when `ready` is `"stdout-json"`, for ports it picks itself.

`{name}` in a step comes from `vars` and from earlier steps' `save`.

The config may also set `timeouts` and `failOn`, at its top level or per surface (`surfaces.web.failOn`), for every flow under it. A flow's own win, then its surface's, then the config's; without any, `--fail-on` and the default time limits apply.

Agent flows run one at a time, in file order, so flows that share one mock see each other's writes in a fixed order. `app.scope: "flow"` gives each flow a fresh app instead. `app.guard` runs once the app is up and must exit 0. `app.files` are written before it starts. With `app.help`, the `listed` check fails when a command the flow runs successfully isn't in the CLI's top-level help.

## Gate a release candidate

The same flows run against a dev server, a pull request's build or a packaged candidate. The flow says where the target goes: `${target}` in `app.start`, `app.cdpUrl`, `app.cli` or a step's argv. The run says what it is:

```sh
flow-review run 'flows/agent/**/*.flow.ts' --target dist/inbox-1.3.0/bin/inbox.mjs --target-version 1.3.0 --fail-on any
```

- `--target` (or `FLOW_REVIEW_TARGET`, or the flow's own `app.target` as a default) fills every `${target}`. A flow that uses `${target}` without one stops with exit 2.
- `report.json`'s `provenance` records the target (its path or URL, `--target-version`, a file's sha256 or a folder's package version), the engine's version, Node, the repository's commit, `--fail-on` and `retries: 0`. flow-review never retries a step or a check.
- `--fail-on any` exits 1 on any failing check, except one marked `known` (a step's `known: "#123"`, or a flow's `known: { check: "#123" }`). Those are reported, and a known defect that passes again is a failing `known` finding, so the mark gets removed.
- `--slack 2` doubles every `maxMs`, for a slow machine, and is recorded.
- The action takes `target`, `target-version` and `slack`, so a release workflow can call it after building a candidate.

## Engines

People see a product through their own browser engine, and a page smooth on one can stall on another: a list that waits on its wheel listener only where the browser can't yield to rendering is smooth in Chromium and stuck in Safari. Every flow-review run that judges what people see should run on the engines the product ships on.

`--engine` (the action's `engine`, or `FLOW_REVIEW_ENGINE`) names them, as one more matrix dimension; the default is `chromium`:

| Engine | What it is | What it stands for |
| --- | --- | --- |
| `chromium` | Playwright's Chromium (headless shell) | Chrome; Chromium-based shells |
| `webkit` | Playwright's WebKit | Safari, and WKWebView in a Mac or iOS app |
| `msedge` | the installed Microsoft Edge (Playwright's `msedge` channel) | Edge, and WebView2 in a Windows app |

```sh
npx playwright install --only-shell chromium && npx playwright install --with-deps webkit
npx flow-review run --engine chromium,webkit,msedge
```

- **Keys.** A cell's key ends `@<engine>` (`flows/a.flow.ts#390x844-light-rm@webkit`), except on Chromium, whose keys are as they were before engines, so recorded times and earlier reports still match. Every finding's `cell` names its `engine`, so findings, evidence and states are keyed by engine.
- **Reports.** `report.json`'s `engines` has each engine's units, failures, findings by check, `gaps` (below) and `notRun`; each table row's `byEngine` has that flow's results per engine, and `provenance.browsers` each browser's version. The summary puts the engines side by side when a run has more than Chromium.
- **Sharding and merging.** Shards split all cells, every engine's together; or give each job its own engine (`engine: webkit` on a Mac runner, `engine: msedge` on a Windows one) and merge them with every engine named: `merge --engine chromium,webkit,msedge`. Name them: an engine whose every shard was cancelled left no report to say it was expected.
- **Leaving an engine out.** A flow's `matrix.engines` lists the engines it may run on. A `cdp` flow attaches over the DevTools protocol, so it runs on `chromium` and `msedge` only (point `app.cdpUrl` at the WebView2 or Edge the cell names). What a run names that a flow leaves out is listed in `engines.<engine>.notRun` and the summary, never dropped quietly.
- **A few cells on an engine.** An engine that stands in for one Chromium already covers (Edge for WebView2, say) can run fewer cells: `"engines": { "msedge": { "cells": ["1280x800-light"] } }` in `flow-review.config.json` runs each flow on msedge only in the named cells (`viewport-theme`, `-rm` for reduced motion). The cells left out are in `engines.msedge.notRun` (with `cells`) and the summary; `list` and `merge` count units the same way.
- **An engine that can't launch** (Edge not installed, say) fails each of its cells with the reason; the other engines' cells still run.
- **Wheel input.** `{ scroll: { wheel: 120, times: 10, intervalMs: 50, target } }` turns the mouse wheel over the target (or the middle of the view) as a person does, on every engine, so a page's own wheel listeners run and the `jank` check judges the frames while it scrolls.

### Known-failing cells

Turning on an engine shows what already fails there. Those are bugs, not cells to skip: list each in `flows/flow-review-known-failing.json` (or `--known-failing <file>`, the action's `known-failing`), with its issue and owner, in the shape the basics gate and window tests share:

```json
{ "about": "Cells that fail on an engine today. The list only shrinks.",
  "entries": [{ "case": "flows/app/scroll.flow.ts", "legs": ["webkit"], "issue": "#1823", "owner": "Chat scrolling (lane)", "why": "dead input scrolling a long channel" }] }
```

- `case` is a flow file (every cell of that flow) or `<file>:<cell name>` (`flows/app/scroll.flow.ts:390x844-light-rm`), split at the first `.flow.<ext>:`; `legs` are engines. `enforce` (default true) false makes what comes off advisory.
- A listed cell's failing findings carry `known` (the issue) and `knownCase`, and never fail the run. Every other failure still does.
- An unsharded run without `--cells` or `--only`, and a merge, judge each listed case on each leg the run names (`knownFailing.notJudged` lists the others): one whose cells no longer fail, or that no longer runs, is a failing `known` finding, so its entry comes off in the pull request that fixes it. (A cell a cancelled shard left missing is a coverage finding instead.) Put `known` in `--fail-on` to fail on it. `report.json`'s `knownFailing` and the summary say which still fail and which come off.
- `flow-review known-failing --check <file> --base <base branch's file>` fails when the list grew: it only shrinks. Nothing is skipped and no limit loosened.

Every check runs on every engine and means the same there. Where WebKit lacks what Chromium measures with, flow-review measures another way, never more loosely, and says so: the `method` on the finding, and `engines.webkit.gaps` in the report.

| Check | WebKit lacks | flow-review on WebKit |
| --- | --- | --- |
| `cls` | the Layout Instability API (`layout-shift` entries) | After anything that can move content (a DOM change, a load, a resize, a font, a running transition or animation), each frame reads where the content in view is (every element whose box meets the view, up to 1500, and a grid of hit tests; the reading costs the main thread a little each such frame) and scores what moved as the API scores a shift: the share of the view the moved elements cover, before and after, times the furthest move over the view's longer side. An element counts as moved when it moved 3 px or more on screen and in layout, so a transform or a scroll isn't a shift; shifts within 500 ms of a key or pointer press are left out, as `hadRecentInput` does. `method: "sampled"` (Chromium: `"layout-shift"`). A shift in the same frame as a scroll isn't seen |
| `jank` (long tasks) | the Long Tasks API | A timer due every 16 ms runs late by as long as the main thread was held; the lateness, plus 16 ms (an upper bound), is the long task. `method: "timer, …"` (Chromium: `"longtask"`) |
| `jank` (slow frames) | Long Animation Frames | A slow frame can't be told apart as waiting on raster, so every frame over `frameMs` counts: stricter than Chromium, never looser. `method` says `no raster split` |
| `keyboard`, `focusVisible` | Tab to every item: WebKit, as Safari and WKWebView ship, moves Tab only between text fields and lists unless the Mac's Keyboard navigation setting is on | Traversals press Option-Tab (`Alt+Tab`), which reaches every item as Tab does in Chromium; a flow step pressing `Tab` or `Shift+Tab` is pressed with Option too |
| constrained mode | the DevTools protocol, which throttles pages' CPU and network | A constrained run on WebKit needs `flow-review constrain` around it, which slows the whole process tree; without it the run is refused (exit 2) rather than run at full speed under a constrained banner |
| `cdp` flows | the DevTools protocol | They run on `chromium` and `msedge` only, listed in `engines.webkit.notRun` |
| `duoBytes` | resource-timing sizes for some responses (one a route answered, say) | An asset fetched with no size is read again from the cache and its body counted (`method` says so), never counted as 0 bytes |
| `errors` | (Playwright puts a style sheet in the page for each WebKit screenshot, which a strict `style-src` refuses) | That one console error is left out while flow-review's own screenshot is being taken; the page's own refused styles still fail. A request the page gave up is `cancelled` in WebKit on macOS and `Load request cancelled` on Linux (`net::ERR_ABORTED` in Chromium) and isn't a failure on either. `states` knows WebKit's stack lines (`fn@url:line:col`) as raw errors, as it knows Chromium's |
| evidence | WebP encoding in a canvas | Crops and moments are PNG, scaled down until they fit the size cap |

`axe`, `contrast`, `targetSize`, `overflow`, `deadSpace`, `repetition`, `designSystem`, `proofNotice`, `states`, `errors` and the duo's checks are the page's own DOM, styles and pixels, and measure the same on every engine. Frame times come from `requestAnimationFrame` and input times from each event's `timeStamp`, both on `performance.now()`'s clock on every engine, so an in-page frame meter reads the same everywhere; CI runs the whole test suite on Chromium and on WebKit, and a fixture list that stalls each wheel only on WebKit, which must fail there and pass on Chromium.

## Checks

Checks run at every `capture` and at the end of the flow. Keyboard and focus run at each `tabTraverse`, or at the end when a flow has none. `states` runs after every step that declares one. Every threshold is the flow's to set, in `checks.thresholds`.

| Check | Fails when | Threshold (default) |
| --- | --- | --- |
| `axe` | axe-core finds a WCAG 2.2 A/AA or best-practice violation (contrast and target size have their own checks). Focus guards (Base UI, Floating UI, Radix, `data-focus-guard`, and `checks.focusGuards`) are left out: they are hidden and focusable on purpose. The `region` rule counts each open popup layer or portal root (menus, listboxes, dialogs, tooltips, `[popover]`, Base UI and Radix portals, and `checks.popupLayers`) as a region of its own, since they render outside the landmarks by design; other content outside a landmark still fails | `axeImpact` (`minor`) |
| `keyboard` | Tab doesn't reach an interactive element, or focus is trapped (inside an open modal, only its contents count). In a composite widget (a listbox, grid, tree, toolbar, menu, tab list, an `aria-activedescendant` container, or items at any depth inside one container that rove one `tabindex="0"`, such as a thread's first post and its nested replies), an element inside another item counts as reached when arrowing there (Home, then Down or Right) and pressing Tab reaches it; the check drives it. An open combobox may take one Tab to accept its suggestion. A control the traversal itself removes isn't missing, and one Tab skipped while it was briefly disabled counts when a second Tab cycle reaches it. A dialog is modal when it is a `showModal()` `<dialog>`, has `aria-modal="true"`, or hides the page behind it (aria-hidden or inert); a toast or other non-modal dialog doesn't scope the checks | — |
| `focusVisible` | a focused element shows no outline, ring or other visible change (computed style, then a pixel diff) | — |
| `contrast` | text falls under its ratio (axe), or an icon-only control's glyph, at the opacity it is drawn with (its own and its wrappers'), falls under the UI ratio against what it is drawn on (its nearest painted ancestor, such as a badge's disc). Both are measured on what the page rests at: once fonts are in and animations and transitions running toward an end have finished (up to 3 s; an endless one isn't waited for), and again, up to three times, when something started moving during the measurement | `contrastText` (4.5), `contrastUi` (3) |
| `paneSeparator` | two side-by-side panes (landmarks, or the `panes` selector) share an edge with no focusable `role="separator"` on it, so the split can't be dragged or resized from the keyboard. Opt in with `checks: { paneSeparator: {} }` (or `{ panes: "<selector>" }`) or call `checks.paneSeparator(page)` | none |
| `targetSize` | a pointer target is under the size on a side, outside WCAG 2.5.8's inline, spacing and user-agent exceptions. A small target is measured by its real hit area: its box and line boxes plus any `::before` or `::after` stretched over an ancestor (the stretched-link pattern) or descendant reaching past it, confirmed by hit-testing: it needs a min × min square of pixels whose centres the browser's hit test gives to it (good to about a pixel, since hit testing snaps edges); the finding reports that hit area | `targetPx` (24) |
| `overflow` | the page scrolls sideways, or a box hides part of its text. An ellipsis or line clamp passes as deliberate when the words it hides are in the accessible name, a tooltip (`title`) or the dialog the control opens shows them, and it still shows the share of its words; text a nested box clips is that box's finding only. Text in a collapsed disclosure isn't cut off: inside a closed `<details>`, a `hidden` or `inert` region, an element with `aria-expanded="false"` (except a control that opens something else, such as a menu button or combobox, whose own text stays on screen), or a box a visible control with `aria-expanded="false"` names in `aria-controls` (a "See more" fold). A fold with no control to open it still counts | `overflowPx` (1), `truncationMinShown` (0.5), `allowTruncation` (false: true accepts every clamp) |
| `deadSpace` | a section's largest empty rectangle is over its share of the section (`main section[id], [data-section]`, or the open modal, where the room beside a button or a hint is fine: a rectangle counts only if both its sides are at least `deadSpaceMinSectionPx`, it covers four such squares, or it runs all the way across or down) | `deadSpace` (0.25), `deadSpaceMinSectionPx` (120) |
| `repetition` | a sentence of the length or more appears more than the count | `repetitionMinChars` (40), `repetitionMax` (2) |
| `cls` | the largest layout-shift session window is over the score | `clsMax` (0.1) |
| `jank` | a long task is over the time, or too many frames are slow while things move (steps, scrolling). A frame is slow when it takes over `frameMs` plus 1 ms (frame times come in whole vsyncs). Where the browser reports long animation frames, a slow frame they cover that shows little main-thread work (scripts, style, layout and paint under `frameMs`, nothing blocking) waited on raster and compositing, which headless Chromium does in software: it is reported as `rasterBound` and doesn't count. A share is judged once a window holds enough frames that no single frame decides it (`jankMinFrames`, default twice 1 / `slowFrameShare`); a click's few frames are its response, which the long-task measure judges | `longTaskMs` (200), `frameMs` (33), `slowFrameShare` (0.1), `jankMinFrames` (20) |
| `designSystem` | an interactive element lacks the design system's marker on itself or close ancestors | `checks.designSystem: { marker, depth: 2 }` |
| `proofNotice` | a picture inside a proof element has no notice (description, figcaption or notice element) | `checks.proofNotice: { proof: "[data-proof]", notice, minChars: 10 }` |
| `states` | a declared state shows too few words, or a raw error (a stack, `undefined`, `TypeError`, an HTTP code) | `stateMinChars` (20) |
| `errors` | the page logs an error or a request fails, except routed failures and `checks.allowErrors`. A Content-Security-Policy violation counts; the engine's own rules (hit-testing the duo's art, hiding words to sample the pixels behind them) go in a constructed style sheet, which a strict `style-src` allows, so they never cause one | — |
| `duoOverlap` | duo art gets in the way. It paints above a control or the words of a text block (hit tests at each one's centre and four inset corners, with the art made hit-testable), or takes the pointer over a control. Words over it read below their contrast on the real pixels behind them (the worst tenth). Or it appears, animates or moves in the working path (the focused element and its form, editor or dialog) during an `act`. Text that isn't painted isn't content: the screen-reader-only pattern (a clip or clip-path leaving an empty or 1 px box, or a box 1 px or less across that hides its overflow), opacity 0 and visibility hidden | `contrastText` (4.5), `contrastLarge` (3) |
| `duoReducedMotion` | under reduced motion, duo art still animates, plays or autoplays video, or shows an animated image | — |
| `duoBytes` | the duo assets a page fetched (what its art references, and `checks.duo.assets`) are over the budget | `duoBytes` (150 KB) |
| `celebrationCap` | a `[data-celebrate]` element comes into view more often than the cap in one flow | `celebrationMax` (1) |
| `quietMode` | after the flow's `checks.duo.quietSteps` and a reload, a duo or `[data-duo-quiet]` element is still shown, or a duo asset is fetched | — |
| `exit`, `status`, `jsonShape`, `fields`, `stdoutRules`, `stderrRules`, `text`, `maxMs`, `maxBytes` | the agent step's expectation isn't met | per step |
| `readOnly` | a `readOnly` flow changed what `app.stateProbe` prints | — |
| `listed` | a command the flow runs to success isn't in the CLI's top-level help (`app.help`) | — |
| `known` | a step marked `known` passes now: remove the mark | — |
| `step` | a step can't be done (its target isn't there, or it ran past `timeouts.stepMs`). It fails whatever checks `--fail-on` names | `timeouts.stepMs` (60000) |
| `timeout` | a cell ran past its time limit and was stopped. Like `step`, it fails whatever checks `--fail-on` names | `timeouts.cellMs` (120000) |
| `unusedRoute` | advisory, never fails the run: a step's `route` matched no request before its routes ended (a `goto`'s at the next `goto` or the end of the flow; another step's at the next step). The finding names the step and the pattern | — |
| `coverage` | merge only: a unit didn't run (its shard was cancelled or wrote no report), ran twice, or, in an advisory flow, timed out. A gated unit's fails the merge (exit 3); an advisory one's doesn't | — |

`checks.only` and `checks.skip` choose checks per flow; `checks.ignore` is a selector every check leaves out.

The duo's markers are `checks.duo: { art: "[data-duo]", quiet: "[data-duo-quiet]", celebrate: "[data-celebrate]", assets, quietSteps }`. Scene art that fades behind text is fine: it fails only when it paints above content, takes the pointer, makes words unreadable or moves where the person is working.

## Moments

At every capture, after every `act` and at each declared `state`, the run notes every empty, loading, error, first-run and success state on screen:

- `data-state`, `aria-busy` on a region or container (a control's own spinner, on a button, link, field, menu item or tab, is its feedback, not a loading state), progress bars and alerts;
- status lines whose words say so (loading, error, empty: never success, since a line saying "Updated" or "Saved" is often standing information);
- lists, tables and grids with nothing in them;
- declared `state`s, which name their element's kind outright. A declared region that isn't on screen is not listed (the `states` check reports it as `not shown`), and no other element stands in for it.

Each one also records whether it holds its Moment: `[data-moment="<kind>"]`, or `checks.moments.marker`.

`report.json`'s `moments[]` lists each as `{ flow, step, cell, kind, selector, hasMoment }`. `flow-review moments [report] --missing --json` lists the states without one, one per flow, kind and element, each with a stable `moment-key: <flow>/<kind>/<selector-hash>` a tracker can deduplicate on. Framework-generated ids (React's, Radix's, Base UI's) are never part of a selector.

## Output

`report/`:

- `report.json` (`flow-review-report/0`): the summary (counts per check, human and agent sides), a table per flow, every unit with its time, key moments, `attachments[]` (external reports such as an Ouro AX X-ray), judges' answers and timing.
- `findings.jsonl`: one finding a line, `{ flow, step, surface, cell, check, pass, measured, threshold, selector, label, evidence, fix, method, ms }`. `cell` is `{ viewport, theme, reducedMotion, engine }`, or null on the agent side; a fault found again at a later capture of the same page (same check, element and measurement; not `cls`, `jank` or `errors`, whose readings are events) is one finding, counted once, with `seenAt` naming every capture; `method` says how the engine measured a check where engines differ ([Engines](#engines)).
- `evidence/`: a crop around each failing element with a red box (with the whole of the modal dialog or popover it is in), PNG or WebP under 300 KB (at most 3 per check per capture, 40 per unit).
- `moments/`: the pictures of the captures a judge packet names, WebP, at most 1600 px wide. `report.json`'s `captures[]` lists every capture, with its `crop` only when it kept the picture.
- `filmstrips/` (opt-in): finding-adjacent viewport frames and contact sheets. `report.json`'s `filmstrips[]` records the capture method, screencast timestamps, per-frame geometry for interactive and ordinary content, device-pixel ratio, named windows, missed/failed samples, transition and post-settle observation windows, and spinner observations. Every frame's geometry is kept; individual images are kept around findings, with the contact sheet showing the full sequence. `filmstrip-packet.json` is a standalone blind packet for transitions not attached to a rubric; rubric packets also contain their ordered filmstrips. Merges stage these images into the merged report.
- **The evidence cap.** A run (a shard) keeps failing finding crops, then judged moments and filmstrip frames/contact sheets, up to `--evidence-max` bytes (default 1 MB; also `FLOW_REVIEW_EVIDENCE_MAX` or the action's `evidence-max`; `none` for no cap). A flow without a rubric still gets the standalone filmstrip packet. `report.json`'s `evidence` records what was kept (`bytes`, `files`), what the cap dropped (including `filmstripFrames` and `contactSheets`) and how many captures or filmstrips no packet named. Every packet says when the cap left out frames; it is incomplete, not a clean review. Use `--evidence-max none` when a complete packet is required. A merge adds up its shards' and lists each in `shards[]`.
- **Sampling checks.** `checks.sampling` (opt-in, `{}` for defaults) samples each step's frames after paint and emits `skeletonDwell`, `motionSpan`, `settleTime` and `stalls` findings per step; see [docs/deterministic-frames.md](docs/deterministic-frames.md#in-a-flow).
- **Filmstrip capture.** `flow-review run --filmstrip` (or `--only filmstrip`; the action's `filmstrip: true`) is opt-in, so ordinary runs keep their existing timing and evidence size. Chromium uses `Page.startScreencast` for every display frame and samples geometry in `requestAnimationFrame`, retaining the protocol timestamp, device-pixel ratio and geometry for each frame. If screencast is unavailable, the report names the interval-sampler fallback; `filmstripIntervalMs` controls that fallback. Capture includes the step's real transition and 1 s of post-settle frames for delayed changes; the active transition window is capped at 3 s. `filmstripObservationMs` and `filmstripMaxWindowMs` tune those windows. Failed screenshots, geometry truncation or contact-sheet failures make the detector/packet incomplete, never clean.

  The detectors judge every geometry sample, not only the ones paired with a frame. The page's geometry is sampled on every `requestAnimationFrame`, with or without a screencast. The screencast can send fewer frames than the page draws (a busy machine drops them), and the interval fallback (WebKit, or Chromium without a screencast) takes a screenshot only every interval, so the geometry the page drew in between is judged too; it isn't stored in `report.json`. A defect found there names the nearest frame, the earlier on a tie, with the frames either side kept for context, and `sampleAtMs` says when the geometry was sampled. Frames remain the evidence for what a person saw: a frame shows what was on screen near that moment, not necessarily the defect itself. Each screencast frame carries the geometry the page drew nearest it, in the order the page drew it. When the page drew nothing new since the previous frame (its main thread was busy while the compositor kept a transition going), the frame carries the previous frame's geometry rather than geometry the page drew long after it.

  **Capture completeness.** The interval fallback schedules a screenshot of every window every interval. When one round of screenshots takes longer than the interval, the slots are spaced to fit it, in whole intervals, and `effectiveIntervalMs` and a notice say so. A window that opens during a step (a popup) is timed when it opens, and the slots widen to fit its screenshots too. An interval counts as captured when a screenshot was taken in it, or the page's animation-frame geometry was sampled in it for every window being captured: a screenshot that runs past its slot (WebKit's do on a busy machine) leaves the page drawing, and the geometry it drew in that time is judged like any other. `sampleOnlyIntervals` counts the intervals covered only by that geometry, and a notice says so; no frame image shows them. `missedIntervals` counts the intervals neither covered (a page whose main thread stalled draws no frames either), and any of those makes the strip incomplete. A notice gives the time missed, each window without a sample, and its nearest samples before and after.

  **The shortest change it can miss.** The sampler takes geometry on every animation frame, skipping frames only to keep its share of a busy page's main thread to about a fifth, and never for more than 20 ms. It never skips a frame in which the page changed the DOM, so a change the page shows for one frame is sampled. It can't sample a frame the page doesn't draw, though: while the main thread is held, nothing is sampled, and on a busy machine a WebKit screenshot holds the page's frames for up to about 100 ms. A change on screen for less time than such a gap can fall inside it and be missed. `longestSampleGapMs` is the longest stretch of a step, from the action on, with no geometry sample in a window; when it is longer than the interval (`filmstripIntervalMs`), a notice names it and when it began. A clean result for a defect shorter than that gap isn't evidence that the defect is absent.

  The deterministic geometry detectors are:
  - `container-content-drift`: content visually separates from its nearest sampled container by more than 8 CSS px beyond its untransformed in-flow layout position. Normal reflow (including an accordion opening) and coordinated parent-and-content movement do not fail.
  - `persistent-spinner`: a marked spinner still present at the end is reported for human review, with the actual measured duration and observation window. It is advisory: a finite capture cannot prove that a spinner will continue forever.
  - `chrome-over-text`: browser hit-testing must put fixed/sticky chrome above readable text, with painted background opacity covering more than 5% of sampled text line boxes. Rectangle overlap behind text and transparent chrome do not fail, nor does `aria-hidden` text, nor text scrolled (a scrollTop above 0) under chrome whose backdrop blur is 48 px or more (the Ouro AX `cut-text` wash threshold). At scrollTop 0 that glass fails like any other chrome.
  - `post-settle-jump`: content geometry changes by more than 24 CSS px after the settle point. A large movement during an active transition is not this defect. The settle point is when the step's action ended, its settle waits included. The waits run on the page, which reports when they ended on its own clock, so a busy test process that learns of it late doesn't move the settle point later. The first geometry observed from then on (a post-settle frame or sample, or the geometry read after the step settles) is what later geometry is measured from, so a change that comes before that read is still caught.
  - `content-flicker`: ordinary content, containers or chrome visible at both ends disappear in an intermediate sample.
  - `off-device-pixel-grid`: a resting transformed control/container edge more than 0.01 device px from the grid, or a one-frame fractional layout edge bracketed by aligned frames.
  - `inputless-subpixel-drift`: geometry that moves by 0.0001 to less than 1 CSS px between consecutive frames with no intervening input.

  Geometry includes semantic containers, text-bearing elements, chrome, status/loading markers and controls, not only interactive targets. A popup opened by a step is sampled and labeled with `window.name` (or a stable `window-N` fallback). A UI step can select a named page with `"window": "filmstrip-preview"`; `"window": "main"` selects the original page. Selection stays active until another window is named, so the flow can continue a real journey in the popup.

  A web flow's `goto` records the navigation and page boot it causes. For a `cdp` flow with `--filmstrip`, flow-review starts CDP attachment alongside a newly spawned `app.start` process and samples the first page it can observe during that startup. A `cdpUrl` may use a `${start.key}` announced by `ready: "stdout-json"`; capture resolves it when the app announces its startup variables, so earlier native boot frames may be missed and are reported incomplete. `app-boot` is also explicitly incomplete if the app was already running, has no `app.cdpUrl`, no page appears in time, or the first page is already loaded by the first sample; it never relabels a settled screenshot as boot. `bootAttachDelayMs` records the delay from process spawn to first sample. Apps whose startup closes the CDP attach window or creates their page before flow-review can attach cannot provide complete native boot evidence; inspect the reported errors rather than treating that packet as clean.
- `judge-packet-<rubric>.json`: per rubric the flows name, the measurements, failing checks with crops and up to 24 key moments. A judge answers with `{ judge, verdict: "approve" | "not yet", moments: [{ step, cell, crop, observation, fix }] }` and never browses; `flow-review judge --merge` rejects an answer that names a step or crop the report doesn't have.
- `summary.md`: the markdown table CI shows.

## In CI

To let some checks block merges and keep the rest advisory, including without admin rights on the repository, see [Gating merges](docs/gating.md).

The action (`action.yml`, `uses: ourostack/flow-review@<tag or commit>`) installs flow-review and the browsers its `engine` input names (Playwright's Chromium and WebKit, cached by Playwright version, with WebKit's system libraries on Linux, whose packages are cached too since the runners' Ubuntu mirror is sometimes slow; the runner's Microsoft Edge for `msedge`), runs, uploads `report/` as an artifact, writes the summary to the job, and fails per `fail-on`. Pin it to a release tag, or to the tag's commit; put the [latest release](https://github.com/ourostack/flow-review/releases/latest)'s tag where the example says `<release tag>`:

```yaml
jobs:
  review:
    runs-on: ubuntu-latest
    strategy: { fail-fast: false, matrix: { shard: [1/4, 2/4, 3/4, 4/4] } }
    steps:
      - uses: actions/checkout@v4
      - uses: ourostack/flow-review@<release tag>
        with: { flows: "flows/site/*.flow.ts", shard: "${{ matrix.shard }}", engine: "chromium,webkit", fail-on: none }
  merge:
    needs: review
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/download-artifact@v4
        with: { pattern: "flow-review-*-of-*", path: shards }
      - uses: ourostack/flow-review@<release tag>
        with: { command: merge, reports: "shards/*", flows: "flows/site/*.flow.ts", engine: "chromium,webkit", fail-on: none }
```

Where a repository's Actions policy doesn't allow outside actions, copy this repository at a release tag into the repository as a local action (`uses: ./.github/actions/flow-review`) and record the tag and commit beside it.

Shards split matrix cells. With `flows/flow-review-times.json` (from `flow-review times`), they split by each cell's recorded time, longest first into the shard with least so far; without it, by count.

### Coverage, cancelled shards and advisory flows

`merge` checks that every unit of `--flows` ran exactly once. A unit that didn't is never a blank: every unit that is missing or ran twice becomes a failing `coverage` finding (`{ check: "coverage", pass: false, unit, gated, measured }`), counted in its flow's row (marked ❌, a row of its own when none of the flow's units ran) and in the summary's failures. A timed-out unit already has its failing `timeout` finding. Whether a gap fails the merge depends on whether the unit's flow gates:

- A flow **gates** when it fails on something: its own `failOn`, else its config's, else `--fail-on`, is anything but `none`. A gated unit that is missing or ran twice fails the merge (exit 3), listed in the summary and as an error annotation in CI. A gated unit that timed out fails through its `timeout` finding (exit 1).
- A flow failing on `none` is **advisory**. Its units that are missing, ran twice or timed out are failing `coverage` findings too, listed in the summary and as a warning annotation in CI, but they don't fail the merge.
- A shard that was cancelled, or failed before writing its report, leaves a folder without `report.json`, or none at all. `merge` reads such a folder as a shard whose units are missing, so each of them is a failing `coverage` finding ("its shard was cancelled or failed and wrote no report"), and names the folder in the summary (`coverage.missingReports` in `report.json`).
- A unit no flow expects (`--flows` and the shards disagree) always fails.
- `--coverage strict` (the action's `coverage: strict`) goes back to failing on every missing or duplicated unit, gated or not.

So a run that gates some checks on one set of flows and only reports on others can merge everything with `--fail-on none`: a hung or cancelled advisory shard shows up as red findings, not a red merge, while a merge of the gated flows with their `--fail-on` still fails on any gap.

## Use the checks as conformance tests

Each check is a function of a Playwright page that returns findings and never throws on a failing page, so a design system or app can hold its own bar in its own tests:

```js
import { checks, expectNoFindings } from "@ourostack/flow-review";

test("buttons meet the bar", async ({ page }) => {
  await page.goto("/stories/button");
  expectNoFindings(await checks.targetSize(page, { thresholds: { targetPx: 24 } }));
  expectNoFindings(await checks.contrast(page, { thresholds: { contrastUi: 3 } }));
  expectNoFindings(await checks.designSystem(page, { designSystem: { marker: "[data-ouro]" } }));
  expectNoFindings(await checks.keyboard(page));
});
```

`checks` has `axe`, `contrast`, `targetSize`, `overflow`, `deadSpace`, `repetition`, `designSystem`, `proofNotice`, `states`, `cls`, `jank`, `keyboard` and `focusVisible`; each takes the same options as a flow's `checks` block. `expectNoFindings` throws an error listing every failing finding with its measurement and fix. Launch the page's browser with `launchBrowser(chromium, options)` to keep it headless outside CI (see [Run it](#run-it)). Install the package from a release tag (`npm install --save-dev --allow-git=root github:ourostack/flow-review#semver:0.x`).

## Capability parity

A flow checks how a screen behaves; a **parity spec** checks whether a product has the capabilities and interaction models a floor asks for, on the data its person really has. It compares capability, not pixels: a floor is the least a familiar product does (keep its interaction model; doing better is the point), checked through stable hooks (ARIA, `data-*` attributes), never through screenshots.

A spec (`flow-review schema parity`) lists surfaces and their capabilities. Each capability has:

- a **detector** over records the product already reads: `records` names which, `scope` the ones it could apply to, `requires` the fields it needs (when no scoped record carries them, the product doesn't read them yet, and the capability is `unread`), and `where` the ones that call for it. Conditions take a dotted `path` and `eq`, `ne`, `in`, `notIn`, `gte`, `lte`, `match`, `exists`, `minItems`, `some` (an array item), `deep` (any object underneath), `anyOf` and `not`;
- a **floor**: data floors (`data: { where, min }`, the share of detected records that must meet `where`) and hook floors (`expect: { selector, min, max, attr, textNot, visible }`: at least `min` matches, at most `max`, each with `attr` and no text exactly in `textNot`, and with `visible` at least `min` of them on screen, after optional `act` steps: `click`, `hover`, `focus`, `press`, `waitFor`, each `optional` if it may not apply), checked with a few detected records open (`samples`, default 3, the same ones every run: the first by salted hash);
- `open: { with, args }`: which of the product's openers shows a record, and the record paths it takes (`${arg}` in selectors is filled from them);
- `owner` and `intent`: who a gap goes to, and the floor in words.

```json
{
  "version": 1, "name": "chat-floor",
  "surfaces": [{ "id": "quotes", "title": "Quoted replies", "capabilities": [{
    "id": "quote-shown", "title": "A reply shows what it quotes", "owner": "team:chat",
    "intent": "A quoted reply shows the quoted author and a preview above the reply.",
    "detect": { "records": "messages", "where": [{ "path": "body", "deep": [{ "path": "type", "eq": "reply" }] }] },
    "open": { "with": "message", "args": { "chat": "chatId", "message": "id" } },
    "floor": [{ "id": "quote-hook", "expect": { "selector": "[data-message-id=\"${message}\"] [data-quote]" } }]
  }] }]
}
```

Each capability ends `pass`, `gap`, `unread` or `not-present` (nothing in the data calls for it). Run one through an adapter, a module whose `setup(helpers)` returns `{ records(name), page, open(page, opener, args), guard, close }`:

```sh
flow-review parity run spec.json --adapter adapter.mjs --out parity [--baseline baseline.json] [--write-baseline baseline.json]
flow-review parity table parity/parity.json
flow-review parity issues parity/parity.json --spec spec.json    # one JSON line per gap: key, owner, title, body
flow-review parity compare parity/parity.json --baseline baseline.json
```

or from code: `runParity({ spec, records, page, open })`, `parityTable`, `parityIssues`, `parityBaseline` and `parityCompare`.

**Read-only and private by construction.** `launchGuarded({ url, allow })` opens a headless page whose context aborts every request and web socket `allow` doesn't pass (by default, only GET and HEAD to this computer), and counts what it blocked. The report (`flow-review schema parity-report`) holds counts, capability and floor ids, reasons (`open`, `step`, `missing`, `extra`, `attr`, `text`, `hidden`, `ratio`) and salted hashes of the records it opened: never a record's text, a name, an id or a picture. `textNot` compares text inside the page. A redirect's later hops and a service worker's fetches are beyond a route's reach, so the guard counts them as `escaped` and `runParity` refuses to report when there are any (contexts must block service workers; `launchGuarded` does). Pass `salt` (the CLI takes the adapter's `salt` or `FLOW_REVIEW_PARITY_SALT`): a secret kept stable on one machine keeps the hashes stable there without letting anyone check a hash against a guessed id; without it the spec's name is used, which only keeps them stable.

**Gaps become issues.** `parityIssues` turns each gap and unread capability into an issue intent with a stable key (`parity:<spec>:<surface>/<capability>`), its owner, a title and a counts-only body ending in a `parity-key:` line, so a product's own filer finds what it filed before and files each gap once. **A baseline guards CI:** run the same spec on made-up data, keep `parityBaseline`'s statuses, and `--baseline` exits 1 when a capability that passed no longer does.

## Constrained computer

`flow-review constrain -- <command>` runs a command, and everything it starts, as on a slow old Windows laptop (the
`old-windows-laptop` profile): CPU 4× slower, memory capped at 2048 MB, Node's file system calls slowed, and the network
slowed through a local proxy. It measures the CPU slowdown it achieved before the command starts, on long work and on
10 ms tasks such as an app's clicks, each against the same work timed with the constraint lifted a moment before, and
refuses to run when long work is off by more than 10% or short tasks by more than 25%, prints a banner before and after, and writes a summary (`--summary`, `flow-review
schema constrained`) with the factor, which limits were enforced or only detected, and which were hit. Windows uses a
job object, Linux in CI a cgroup, macOS a stop/continue duty cycle and a memory watch. Browser pages are slowed through
DevTools: `flow-review run --constrained old-windows-laptop`, or `constrainPage` and `constrainCdp` (WebView2 too) in
any harness, switched on by `FLOW_REVIEW_CONSTRAINED`. It is independent of the review engine. It, and the CPU
throttling of pages, runs only on a CI runner or on a disposable machine that sets `FLOW_REVIEW_CONSTRAIN_SANDBOX=1` (a
Dev Box made for the run), refusing anywhere else before it starts anything, and kills everything it started when the run ends or passes
`--timeout-minutes`. See [Constrained computer](docs/constrained-computer.md) for each resource on each platform, what
isn't slowed, and why it loads nothing but the tree it slows.

## Develop

```sh
npm ci && npx playwright install --only-shell chromium && npm test
```

The tests plant one defect per check in a fixture page and check that the check fails it and passes the clean page, on Chromium and (in CI, `FLOW_REVIEW_ENGINE=webkit`) on WebKit, and run the CLI end to end on a fixture app (`test/fixtures/`): sharding, merge, the coverage guard, time limits and judge answers. The constrained-computer tests (`npm run test:constrain`, last in `npm test`) measure speed, so they run on their own, one at a time, and only where `flow-review constrain` may run (CI, or a declared sandbox; elsewhere they are skipped); CI runs them on Windows, macOS and Linux. `test/no-load-generators.test.mjs` fails any harness here that spawns `yes`, `stress` or `stress-ng`, or loops without end.

## Not in v0 yet

Electron launch (use `cdp`), driving a native WKWebView or WebView2 app window directly (WebKit and Edge stand for them; a WebView2 is reachable as a `cdp` flow), YAML flows, component-boundary contrast for form fields, a pixel-level focus-ring contrast measure, Chrome trace-based frame timing (frames come from requestAnimationFrame sampling, attributed with long-animation-frame timing), and per-step check overrides.

## Contributing and licence

See [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed; see [LICENSE](LICENSE).
