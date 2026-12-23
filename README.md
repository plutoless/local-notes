# Local Notes 0.1

Local Notes is a desktop app for Markdown notes and confirmed actions. It works offline and opens an isolated Sample directory on first launch. Syncthing handles optional file synchronization between devices. Local Notes runs without a sync service.

**macOS is the active development target.** Mobile development is paused. The Android source and build script remain in the repository for future work. See the [desktop scope](docs/agents/validation.md#desktop-scope).

## Run on macOS

Open `dist/LocalNotes.app`. The Apple Silicon build uses an ad hoc signature and has not been notarized by Apple.

On Mac, the default window shows a list of recent notes on the left and a writing pane on the right. Click a note to edit it. Changes save automatically. Press **Command–K** to search the list or **Command–N** to start a note. Press **Command–Return** to save the new note.

The **今天** row previews the first planned action and counts up to seven, showing **7+** for longer plans. Open it for the full list and cross-day review. Use **•••** for bulk organization, project progress, AI review and sync inspection. Choose **完整工作区** for the full navigation or **返回简洁笔记** to return. This preference stays on this Mac. Changing layouts leaves your files, plans and drafts in place.

Try the samples first. When ready, select a dedicated notes subdirectory in your synchronized folder. Avoid selecting a parent directory containing unrelated private data.

Press **Control–Option–Command–N** in any Mac app to start or resume Quick Capture. Write in the body and press **Command–Return** to save a standalone Markdown note and return to the previous app. A title is optional. Switching away or pressing Escape hides the window and keeps the draft on this Mac, separate for each workspace. The in-app capture drawer resumes the same draft. **Command–K** still opens search in the main window.

Choose **另记一条** to put the current draft aside and capture something else. The temporary draft resumes first after a restart. Save it to create a separate Note, or choose **放弃这条** and confirm. The next capture resumes the original draft. A screenshot or document alone is enough to save. Both drafts and their pending attachments stay private to this Mac and workspace.

Closing the main window leaves the shortcut active. Click the Dock icon to reopen the window, or use **Command–Q** to quit and release the shortcut. The app menu indicates if another app has already reserved the shortcut.

## Implemented features

Confirmed actions start empty and are independent of Markdown checkboxes. Create and edit actions offline with To do, In progress, Waiting, Completed, and Canceled states; filter by state, reopen retired actions, and inspect immutable history. Actions have stable IDs, descriptions, optional initiative IDs, due dates and waiting conditions, and source references. A date is required before an unfinished action can appear overdue.

In the full workspace, Home opens with **最近笔记** (Recent Notes) beside the first seven Actions in **今天** (Today). Choose **查看今天** for a longer plan. From **全部行动**, select a To do or In progress Action for Today. This changes its planned day independently of its due date. The selected day and order travel with the workspace. If a second Mac was already open during file exchange, reopen the workspace to pick up the incoming plan.

Earlier Current Focus selections appear in **待安排** in their existing order. Unfinished selections appear under **昨天未完成** or **更早未完成** until you choose to continue or leave them unplanned. Nothing rolls forward automatically.

Recent Notes includes unclassified and archived files. New and edited Notes appear first by file modification time. Reading a Note leaves its position unchanged. Open a Note to keep the list beside the editor. With focus in the list, use ↑ or ↓ to move and Return to open. Choose **返回笔记库** from Recent Notes to restore your Library filters.

Choose **多选** to link Notes to an Initiative or a Topic without copying their contents. A Topic can outlive the Initiative.

The editor reveals Markdown syntax in the active paragraph. Paste links, formatted text or code into either the Note editor or Quick Capture. The note editor retains local autosave, unsaved draft recovery, full-text search, path-sorted lists, favorites, basic Markdown reading and checkbox editing, move/rename, external change detection, and saving conflicts as copies. Favorites and indexes do not synchronize across devices. Source files remain Markdown.

Confirmed action JSON and full immutable revisions live in `LocalNotesData/` under the selected root. A workspace ID separates data, local indexes, and drafts across roots. SQLite lives in app-private storage outside the synchronized directory and is rebuilt from JSON. No old checkbox aggregation is migrated, and action state changes never check source Markdown boxes.

In an existing Note, choose **编辑** and paste a screenshot or drop images, PDFs or common office documents into the body. Each file can be up to 32 MiB. The app stores a verified copy under the workspace’s `Attachments/` directory and inserts a relative Markdown link. Reading mode displays images inline. Click an attachment to open the saved copy. Moving the Note in the app updates these links. Deleting a link leaves the file available to other Notes.

Scanning skips hidden directories and Credentials and lists only Markdown files up to 2 MB. Reminders, tags, and rich text are not supported yet. Due dates belong to confirmed actions. Reading mode supports basic headings, bold text, code, and tasks; it is not a complete Markdown renderer. The directory option currently sorts paths rather than displaying a directory tree.

Initiatives organize an undertaking's title, goal, current progress and Active, Later or Ended state. Link existing Markdown as working notes or references without moving or copying it, create a linked note inside an initiative, and assign the same confirmed actions from either entry point. Ending requires an explicit choice for each unfinished action. Changed and missing sources remain visible; ambiguous external moves require manual relinking. Failed link updates after an in-app move expose a retry in the note editor.

## File protection and limitations

Before saving, the app compares the current file contents with the loaded version. If an external change is detected, it stops overwriting and allows the edit to be saved as a separate copy. Before each modification, the previous contents are saved in the app-private History directory, retaining the latest 200 snapshots.

External editors and Syncthing do not follow the app's locking protocol. Comparing contents before saving cannot eliminate a very short concurrent-write race. Test with sample files first and enable Syncthing version history before connecting real notes.

## Development on macOS

The shared interface uses React and TypeScript with compiled Tailwind 4. JavaScript controllers handle domain logic, navigation and task lifecycles. Typed views handle presentation. The Mac app uses Swift and WKWebView with a native file bridge. The lockfile pins dependencies. The app bundles its assets locally and runs without Node.js, a development server or a CDN. See [frontend ownership and packaging](docs/architecture/renderer-convergence.md).

Development requires the Xcode toolchain. The desktop target is macOS 13.3 with WebKit 16.4-era capabilities. A successful build alone does not establish minimum-version compatibility.

```sh
npm ci
npm run typecheck
npm run build:web
npm run check
npm test
npm run build:mac
```

## Validation

Follow the [project validation policy](docs/agents/validation.md): behavior-focused unit tests first, focused real-adapter integration tests, and only justified browser or affected native checks. `npm test` requires the macOS Swift toolchain for integration with the production file/SQLite adapter.

The browser interaction suite requires Playwright and a Chromium installation:

```sh
npm ci
npm run build:web
CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm run test:ui
```

Keep run-specific evidence in ignored local output or CI artifacts, and publish concise results in PR descriptions or issue comments. Historical validation artifacts are not part of the current source tree. Existing harnesses may write to the ignored `docs/validation/` directory; those files must not be added to Git.

## Optional local meaning search (Mac)

Global search keeps keyword results first. The optional E5 service adds separately labeled related passages in the same search field. It works with notes, initiatives, and actions in the active workspace. The first page can show up to five related excerpts alongside keyword results. A match opens or copies the stored source.

Setup requires Python 3.11 or later and about 135 MB for the pinned multilingual E5 Small model and tokenizer. Run the commands only if you want to download the local model files:

```sh
model_dir="$HOME/Library/Application Support/LocalNotes/MeaningSearchModel"
model_url="https://huggingface.co/Xenova/multilingual-e5-small/resolve/761b726dd34fb83930e26aab4e9ac3899aa1fa78"
mkdir -p "$model_dir"
curl --fail --location "$model_url/onnx/model_quantized.onnx" --output "$model_dir/model_quantized.onnx"
curl --fail --location "$model_url/tokenizer.json" --output "$model_dir/tokenizer.json"
python3 -m venv build/meaning-runtime
build/meaning-runtime/bin/python -m pip install 'onnxruntime==1.23.2' 'tokenizers==0.22.1'
build/meaning-runtime/bin/python scripts/meaning-search-server.py --model-dir "$model_dir"
```

The service verifies both model files at startup and uses a Unix socket restricted to the current macOS user. Open global search and enable **本机语义检索** for the current workspace. The setting is device-local and starts off for each workspace. While enabled, queries and changed source passages go to this local process. Its rebuildable index lives under `~/Library/Application Support/LocalNotes/MeaningSearch`, outside the synchronized workspace. Disable the option to stop requests, or stop the service and use keyword search. Restart the service and refresh the index to recover from unavailability.

Multilingual embeddings support Chinese and English input. Same-language paraphrase retrieval is more reliable than cross-language retrieval on the evaluated synthetic cases. Scores are used for relevance ranking and do not establish that a passage answers the query.

For the real-model browser check, build the web assets, then run:

```sh
LOCAL_NOTES_MEANING_MODEL_DIR="$model_dir" \
LOCAL_NOTES_MEANING_PYTHON="$PWD/build/meaning-runtime/bin/python" \
CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
node tests/meaning-search-ui.mjs
```

The test starts its own service with an isolated private socket and index.

## AI suggestions

Organize supports one OpenAI-compatible Chat Completions endpoint (`POST`, Bearer authorization, non-streaming `choices[0].message.content` containing JSON). Configure the full HTTPS endpoint, model and API key on each device. Mac also accepts HTTP at `127.0.0.1` for a controlled local service. Redirects are refused. Network failures and invalid responses require explicit retry; requests have finite timeouts. No real provider is bundled or called automatically.

Select 1–20 notes from a directory page, preview the exact system and user messages, then start. Long notes are sent in complete, sequential 6,000-character fragments with offsets, progress and completed coverage. Cancel stops the active native request; completed suggestions remain saved, and explicit retry resumes incomplete fragments. Previewing again starts new coverage. Repeated equivalent suggestions from the same evidence are deduplicated. Source text is treated as untrusted input; no tools, file writes or confirmed-state changes are exposed to the service.

Evidence-backed initiative, topic, relationship, progress and action suggestions are saved in `LocalNotesData/candidates/` with immutable revisions and a rebuildable private SQLite index. Quotes must occur in the fragment sent. Suggested placement and relevance are model claims, not confirmed facts. Open the evidence to read the original Note. Review each Action suggestion separately. If two selected passages give different dates for one commitment, compare both sources and choose a date or leave it blank. Only confirmation creates the Action.

The Initiative activity reminder is computed locally. Review the proposed source list and exclude material before choosing **发送并拟稿**. References and embedded attachment contents are excluded by default. Compare the draft with the current Progress and its sources, then reject it or edit and adopt it with **确认采用**. Confirming an Action does not change Progress.

The Mac app stores credentials and service settings in an owner-only settings file in Application Support, outside synchronized JSON, notes and model messages. Saved credentials are never returned to the WebView; password entry is cleared after saving. The settings file is unencrypted. Service response bodies and credentials are not logged. Manual features remain available without configuration or connectivity. See [issue #6](https://github.com/plutoless/local-notes/issues/6) for the delivery discussion and [the validation policy](docs/agents/validation.md) for current check and evidence requirements.
