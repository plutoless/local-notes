> Current final ownership: [renderer convergence](renderer-convergence.md). This document also records the original slice boundary; historical coexistence descriptions below are superseded by #102.

# Shell and Current Focus ownership

Issue #93 consumes the #92 pinned React/TypeScript/Tailwind 4 pipeline and semantic
CSS variables. Support targets remain macOS 13.3 / WebKit 16.4 and Android 8 / API
26 with WebView 111+. No schema, storage, native transport or lifecycle registration
changes are introduced.

| Surface | DOM owner | Existing behavior authority |
| --- | --- | --- |
| Sidebar navigation, capture and directory controls | `ShellContent` in `#shell` | `app.js` navigation/flush/workspace guards |
| Directory name/path and hidden count | Shell model via `shellUpdate` | `directoryLabel` stable adapter and Library count |
| Synchronization opener | Stable `SyncScreen` entry point with React panel descendants in explicit `#shell-legacy-utilities` island | Existing synchronization/leave controller |
| Header search and search return | Existing header adapter; React `SearchContent` dialog | Single `SearchScreen` and document shortcut listener; see `search-react.md` |
| Current Focus sections, rows, menus and continuation | `FocusContent` in shared `#items` while home owns it | `FocusScreen`, Action/Initiative repositories and existing task drawers |
| Reading continuation and home return | React home rows and delivered shared reader | Existing workspace-scoped `ReadingHistory`, source fingerprints, app generation fences and `sourceOrigin` |
| Library/reader | Delivered #92 React owners | See `library-react.md` |
| Favorites, capture, Topics, classification and note locations | Typed React note views with retained C sheet/task controllers | See `note-forms-react.md` |
| Actions | React controls/rows via stable `ActionScreen` ports | See `actions-react.md` |
| Synchronization dialog contents | React comparison/editor via stable `SyncScreen` | See `sync-react.md` |
| Initiatives, Organization | Existing legacy controllers/explicit islands | Their unchanged repositories, task guards and drafts |

The shell renders once synchronously before legacy controllers register controls.
Navigation selection and `aria-current` are derived from the same model, including
initial startup. Search/capture invoke the existing single entry points; React does
not register document/native shortcuts, exit handlers, observers or storage events.
The directory adapter binds once for the document lifetime; its returned disposer
removes only its own binding. The shell's `dispose()` unmounts its root. These
application-lifetime owners end with document destruction; they are not mounted
and remounted for routes or workspaces. No effect performs writes or requests.

`FocusScreen.release()` invalidates in-flight results, cancels its queued background
refresh and synchronously unmounts its root before any legacy/shared-list renderer
or workspace reset writes `#items`. Repository identity plus request generation
remain the async authority. Submitted saves settle in their originating repository;
post-save refresh/focus runs only while that request still owns home. Pagination,
recovery, removal and reorder retain existing serialized writes and expected-base
records. Today reads neighbors across page boundaries and normally moves one
Action between adjacent ranks. If offline additions tie those ranks, it can
move the adjacent Action in the opposite direction for the same swap.

When both sides are tied, the move can open a gap by writing extra revisions
within the tied groups. Each write rechecks the affected rows against disk.
Preparatory writes preserve visible order until the final swap. If interrupted,
refresh or reopen Today to read the saved revisions and retry the move if
needed. Recovery retains those revisions and never replays an unfinished swap.

Within home, keyed action/path nodes survive ordinary refreshes. Native disclosure
open state, focus and both scrollports are retained; restoration addresses surviving
DOM controls rather than writing React content. Active legacy drawers retain their
existing Save/Discard/Continue decision, drafts and source identities. Reading hints
remain private localStorage navigation metadata, bounded to three entries per
workspace; no source/record schema changes. Home performs bounded record queries
and never reads Markdown bodies. Explicit continuation reads only its chosen note,
checks source identity, reports changed/missing content and returns to home context.

The catalogue imports the same consumed shell and Focus components. It has no
storage or AI callbacks. Record actual browser/storage, packaging, source bindings,
failures and unrun native/minimum-version boundaries in the PR. Keep raw evidence
outside Git under [the validation policy](../agents/validation.md).

See [synchronization ownership](sync-react.md) for #101 panel, draft and bridge boundaries.

## Selected composition adoption (#124)

The shell uses the same pinned official Button facade and semantic theme adopted
by #123 (see [component provenance](../design/issue123/ADOPTION.md)). No new
primitive family or overlay owner is introduced. Workspace identity stays visible;
its full path and chooser remain in the native disclosure. Actions has a direct
navigation entry alongside Notes and Initiatives. Compact controls preserve real
44px targets, wrapping, independent selected/hover/focus treatments, and scrollable
navigation on short or narrow windows.

Home keeps one visible heading, primary creation and collection actions before
secondary management in both DOM and visual order. Reading entries display full
relative paths to distinguish same-named sources. The existing continuation return
context now retains both collection and inner list scroll positions. Existing
workspace/request fences, active-task leave decisions, bounded queries, and reader
ownership remain authoritative. The optional right Reference desk is unchanged
and remains collapsed by default. The catalogue imports these production consumers.
