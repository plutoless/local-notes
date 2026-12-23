## Writing language

Communication with the user may use any language.

Use English by default for all written project material, including:

- Repository documentation, READMEs, requirements, specifications, and plans.
- Code comments and docstrings.
- GitHub issue titles, bodies, and comments.

Apply this rule to all new or edited project material, regardless of the language
used in the conversation. Do not require the user to request English each time.

## Development scope

Develop for the macOS desktop. Shared `web/` changes for desktop features are in
scope. Leave `android/`, `scripts/build-android.sh`, mobile-only layouts and
mobile-specific touch interactions unchanged unless the user explicitly requests mobile work.
Preserve any existing local `build/dev.keystore` during cleanup so development
builds can use the same signing identity when mobile work resumes.
Follow the [desktop validation scope](docs/agents/validation.md#desktop-scope)
when older plans or issues call for mobile work.

## Agent skills

### Issue tracker

Track work in GitHub Issues for plutoless/local-notes.
See docs/agents/issue-tracker.md.

### Triage labels

Use the five default triage labels.
See docs/agents/triage-labels.md.

### Domain docs

Use a single-context layout: GLOSSARY.md at the repository root and docs/adr/.
See docs/agents/domain.md.

### Validation

Use layered testing: primarily behavior-focused unit tests, focused real-adapter
integration tests, and a small number of justified UI end-to-end journeys. Prefer
browser validation when UI verification is needed. Run affected macOS checks for
host, bridge, resource, lifecycle, or OS integration changes. Ordinary UI native
compatibility replay is deferred to release-level checks.
Do not commit validation artifacts, including screenshots, logs, traces, result
dumps, manifests, or per-run validation/review reports, even when written in
Markdown. Keep them in ignored local output directories or CI artifacts and put
concise validation results in the PR description or issue comments. Maintained
test code, reusable fixtures, and project validation policy remain versioned.
See docs/agents/validation.md.
