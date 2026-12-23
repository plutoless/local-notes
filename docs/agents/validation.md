# Validation policy

## Desktop scope

As of 2026-12-23, macOS is the active delivery target. Apply the checks below
to desktop behavior, shared code and the affected Mac integrations. Keep
shared regression tests, including narrow desktop window coverage.

Mobile development is paused. Unless the user explicitly requests mobile work,
skip mobile-specific implementation, Android builds, device tests and mobile
release checks. They do not block desktop PRs or releases, even when older
specifications or issues list them. Report any relevant unrun mobile checks
as deferred. Desktop results provide no evidence of Android compatibility.

Standalone Syncthing tests also remain deferred and nonblocking unless explicitly
requested. Report skipped standalone Syncthing checks as deferred. Preserve
previous results and distinguish builds from runtime checks.

## Validation artifacts stay out of Git (maintainer-approved, 2026-11-21)

- Do not add or commit run-specific validation artifacts to the repository. This includes screenshots, recordings, logs, traces, DOM/accessibility dumps, test-result JSON, timing measurements, source/artifact hash manifests, and generated or handwritten per-run validation and review reports. Markdown format does not make a validation artifact project documentation.
- Existing harnesses may continue writing to the ignored `docs/validation/` directory. They must create their output directories on a fresh checkout rather than depending on tracked evidence.
- Store local evidence under ignored output such as `build/validation/<issue>/<head>/`, or retain it as CI artifacts. Preserve failed attempts and relevant source/head bindings there; keeping evidence out of Git does not authorize deleting failures or weakening validation.
- Put a concise validation summary in the PR description or issue comments: the relevant source revision, checks performed, results, known failures, and deferred/unrun boundaries. Link to retained artifacts when available and state retention/access limitations honestly. Do not copy raw output into versioned documentation.
- Continue to version maintained test code, reusable synthetic fixtures, intentional test baselines, validation policy, and durable design/architecture documentation. Do not use a blanket filename rule that would exclude source or tests merely because their name contains `validation`.
- Before committing, inspect the staged file list and exclude validation output. Do not force-add ignored artifacts. Remove validation artifacts introduced by an active PR from that PR's tracked changes while retaining the local evidence and updating affected links and summaries.
- Ignore rules do not untrack files already in Git. Do not rewrite published history or perform an unrelated bulk deletion as part of an issue delivery. Existing tracked artifact cleanup should preserve any necessary local evidence and remain an explicitly scoped change.

This policy supersedes older requirements to commit validation evidence or reviewer reports under `docs/validation/` or elsewhere. It changes evidence storage and publication, not the checks or reviews required for acceptance.

## Layered testing policy (maintainer-approved, 2026-11-21)

This refines browser-first acceptance: most behavior should be covered by fast unit tests, with focused integration tests and only a small number of essential UI end-to-end journeys. It supersedes blanket per-issue full-UI or full end-to-end requirements below, without removing product behaviors or accepting known product regressions. Browser-first describes the preferred execution surface when UI verification is necessary, not the default layer for every test.

1. **Unit tests are the default.** Cover meaningful behavior through stable public module interfaces: filtering/sorting/pagination, parsing/render models, search/scopes, validation, draft/lifecycle state transitions, async request fencing and focus/selection restoration decisions. Control time, event ordering and external inputs where needed. Avoid private-method assertions, internal collaborator call counts, implementation mirrors and tests of trivial reversible edits. Do not impose test-count percentages or add cases merely to meet a quota.
2. **Use focused integration tests for real contracts.** Verify storage/repository persistence, indexes, bridge request/response contracts, conflict handling and restart/readback against isolated real adapters. Unit tests with mocked storage cannot establish persistence or cross-module compatibility. Keep these tests below the UI when the contract can be exercised directly.
3. **Keep UI end-to-end tests small and purposeful.** Cover only critical cross-layer journeys and behavior that lower layers cannot establish. Prefer the actual application in a browser preview, with real isolated storage adapters when persistence is involved. Use representative save/readback, search/open/return and discard/recovery journeys instead of multiplying full workflows across every variant. Use focused browser interaction or visual checks for layout, actual DOM focus, caret/selection and browser event wiring; unit tests of restoration decisions do not prove real DOM behavior. Do not repeat the entire unit-test matrix through the UI.
4. **Native checks are exceptional and change-driven.** Apply the retained browser-first host/transport/packaging/resource/lifecycle/OS-integration criteria. Ordinary shared UI native compatibility replay remains a release-level check, not a per-issue gate. Preserve the distinction between browser, integration, native and physical-input evidence.
5. **Choose validation from the diff and risk.** For each change, identify the public behavior under test, selected layers and why any UI/native checks are needed. Run affected fast tests and relevant integration tests; select focused UI checks where warranted. Reserve the full maintained UI suite for broad shared renderer/state/focus/layout changes, uncertain cross-page impact or release validation, with a concrete reason. Documentation-only policy edits need consistency/diff checks, not app builds or browser/native replay. Do not rerun unrelated suites or duplicate passing evidence without a new change, failure or unresolved concern.
6. **Retain truthful completion gates.** Existing behavioral acceptance, source preservation, independent final-head Standards/Spec reviews and normal merge gates remain. Preserve failed evidence. A known failing product behavior still needs a fix; changing test layers does not make it pass. Record replaced or deferred checks and justify their coverage mapping. Reuse valid existing evidence for unchanged behavior; do not rewrite delivered tests wholesale or delete useful regression coverage merely to change suite ratios.

## Browser-first acceptance policy (maintainer-approved, 2026-11-21)

This is an explicit change to the acceptance method for existing and future work. It supersedes earlier blanket requirements for per-issue packaged-Mac, OS-injected keyboard, actual native IME or native clipboard evidence for shared UI behavior. Preserve the requested product behavior, source/data protections, failure records and final-head review requirements.

- For the small set of UI checks selected under the layered policy, validate layout, reading/Markdown, forms, search, browser keyboard navigation, focus/selection/return, save/discard and cross-page journeys in the actual shared application running in a browser preview. Exercise real controls and observable outcomes. Parser/unit tests, static mockups and mocked storage alone do not establish application acceptance.
- Persistence/index/search journeys must use isolated real Markdown/record storage and indexes through the existing repository/storage adapter and bridge contract, with persisted readback and reload/continuation checks as applicable. State exactly which native transport or OS integration the browser adapter does not exercise. Use synthetic/private-safe fixtures; this policy grants no model download or private-note processing consent.
- Native checks remain required when a change affects native host implementation, bridge transport/wiring, packaged/custom-scheme resource loading or allowlists, app lifecycle/termination, OS shortcut registration, system clipboard integration, native text-input/IME integration or platform compatibility. Run only the affected checks. Native packaging/build verification remains applicable when shipped assets or resource integration change. UI code receiving keyboard/composition events alone does not mandate an OS-input replay for every issue.
- For ordinary shared UI issues, move the previous native compatibility/actual-IME/OS-input replay requirements to release-level checks, nonblocking for the individual PR. Record them as deferred by this user-approved policy, never passed. Browser coverage does not prove native integration. For example, #92 still needs actual Mac packaged custom-scheme/bootstrap/resource-security checks because it changes that integration; it does not require replaying every UI journey natively.
- Existing issues #65, #82, #84, #85, #86 and #105 may be accepted on sufficient current-head browser/application-storage evidence plus applicable checks and separate Standards/Spec review when production host integration is unchanged. Reassess old missing-native dispositions under this policy. Actual product regressions, failed browser/storage checks, source loss, required host-integration failures and unknown resource custody still block the affected delivery.
- Do not queue or grant optional native replays for routine UI acceptance. If an owned native test is already running, complete safe cleanup and input/clipboard restoration before releasing custody; do not kill unknown processes or clear a lease by age. The coordinator must reconcile existing #65/#82/#105 GUI requests and ask the original workers for browser-first completion reports instead of continuing the optional native queue. Native test-executor construction is deferred; do not create implementation work for it under this policy.
- Final-head review, six-worker accounting, normal merge gates and dependency availability remain required. Release-level native checks must be reported separately; they do not silently become passed or block unrelated UI PRs.
