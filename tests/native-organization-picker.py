"""Exercise the Mac picker, storage queue and URLSession against isolated directories."""
import importlib.util
import json
import os
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

spec = importlib.util.spec_from_file_location("probe", Path(__file__).with_name("native-candidate-review.py"))
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


def drive_sheet(source):
    # Only the test build preselects a directory and completes the visible AppKit sheet.
    marker = "panel.beginSheetModal(for: window)"
    assert source.count(marker) == 1
    return source.replace(marker, '''
        let fixture = reviewProbe.directory
        let target = try! String(contentsOf: fixture.appendingPathComponent("target"), encoding: .utf8)
        panel.directoryURL = URL(fileURLWithPath: target)
        Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { timer in
            guard panel.isVisible else { return }
            FileManager.default.createFile(atPath: fixture.appendingPathComponent("visible").path, contents: nil)
            let confirm = fixture.appendingPathComponent("confirm")
            if FileManager.default.fileExists(atPath: confirm.path) {
                timer.invalidate()
                try! FileManager.default.removeItem(at: confirm)
                self.window.endSheet(panel, returnCode: .OK)
            }
        }
        ''' + marker)


arrived = [threading.Event(), threading.Event()]
release = [threading.Event(), threading.Event()]
fragments = []


class Service(BaseHTTPRequestHandler):
    def do_POST(self):
        messages = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"]
        fragment = json.loads(messages[1]["content"])
        index = len(fragments)
        fragments.append(fragment["start"])
        if index >= 2:
            self.send_error(409)
            return
        arrived[index].set()
        if not release[index].wait(30):
            self.send_error(504)
            return
        candidate = dict(type="action", content="Native A suggestion", placement="A", reasoning="Evidence",
                         relevance="For review", sources=[dict(fragmentId=fragment["fragmentId"], quote=fragment["text"][:20])])
        payload = json.dumps({"choices": [{"message": {"content": json.dumps({"candidates": [candidate]})}}]}).encode()
        try:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *args):
        pass


with tempfile.TemporaryDirectory(prefix="picker-", dir="build") as temp:
    probe.OUT = Path(temp).resolve()
    probe.APP = probe.OUT / "Picker.app"
    a, b, private = [probe.OUT / name for name in ("A", "B", "Private")]
    for directory in (a, b, private):
        directory.mkdir()
    (a / "selected.md").write_text("Selected synthetic note. " * 600)
    (b / "independent.md").write_text("B only")
    (probe.OUT / "target").write_text(str(b))
    server = ThreadingHTTPServer(("127.0.0.1", 0), Service)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    (private / "ai-service.json").write_text(json.dumps(dict(address=f"http://127.0.0.1:{server.server_port}",
                                                            model="controlled", token="synthetic-picker-token")))
    probe.build(drive_sheet, "dev.localnotes.validation.picker")
    env = dict(os.environ, LOCAL_NOTES_TEST_ROOT=str(a), LOCAL_NOTES_TEST_PRIVATE=str(private),
               REVIEW_PROBE=str(probe.OUT), CFFIXED_USER_HOME=str(probe.OUT))
    app = subprocess.Popen([str(probe.APP / "Contents/MacOS/LocalNotes")], env=env)
    call, wait = probe.command, probe.wait
    try:
        wait("!!document.querySelector('[data-view=organize]')")
        call("document.querySelector('[data-view=organize]').click()")
        wait("!!document.querySelector('#ai-selection input')")
        call("document.querySelector('#ai-selection input').click(); document.querySelector('#ai-preview').click()")
        wait("!document.querySelector('#ai-send').disabled")
        # Exercise the native identity and validation outcomes before the run.
        bad = probe.OUT / "Invalid"
        metadata = bad / "LocalNotesData"
        metadata.mkdir(parents=True)
        (metadata / "workspace.json").write_text("{}")
        for target, expected in [(a, {"unchanged": True}), (bad, {"error": "Invalid workspace metadata"})]:
            (probe.OUT / "target").write_text(str(target))
            (probe.OUT / "confirm").touch()
            result = call("const {native} = await import('./bridge.js'); try {return await native('choose')} catch (e) {return {error:e.message}}")
            assert result == expected, result
            assert Path(call("return (await (await import('./bridge.js')).native('workspace')).root")) == a
        (probe.OUT / "target").write_text(str(b))
        (probe.OUT / "visible").unlink()
        # Delay delivery of choose to the page, leaving the old JS generation live
        # after native commit. Capture real transport completion in this interval.
        call("""
          window.native = (await import('./bridge.js')).native;
          window.a = (await native('workspace')).workspaceId;
          const deliver = window.nativeReply;
          window.nativeReply = (id, result) => {
            if (id === window.pickId) { window.finishPick = () => deliver(id, result); return; }
            if (id === window.flightId) window.flightReply = result;
            deliver(id, result);
          };
          const stringify = JSON.stringify;
          JSON.stringify = function(value, ...args) {
            if (value?.cmd === 'choose') window.pickId = value.id;
            if (value?.cmd === 'aiAnalyze') { window.flightId = value.id; window.approved = value.messages; }
            return stringify(value, ...args);
          };
          document.querySelector('#ai-send').click();
        """)
        assert arrived[0].wait(10), "first approved request did not reach loopback"
        call("document.querySelector('#choose').click()")
        deadline = time.monotonic() + 10
        while not (probe.OUT / "visible").exists() and time.monotonic() < deadline:
            time.sleep(.05)
        assert (probe.OUT / "visible").exists(), "AppKit sheet did not open"
        release[0].set()
        assert arrived[1].wait(10), "sheet prevented the next approved fragment"
        records = list((a / "LocalNotesData/candidates").glob("*.json"))
        assert len(records) == 1
        saved = records[0].read_bytes()
        assert call("return Boolean(window.pickId && window.flightId)"), "bridge IDs not observed"
        (probe.OUT / "confirm").touch()
        wait("typeof window.finishPick === 'function'")
        current = call("return await native('workspace')")
        assert Path(current["root"]) == b, current
        wait("window.flightReply?.error === 'Canceled'")
        args = "workspaceId: window.a, messages: window.approved"
        stale = call("try { await native('aiAnalyze', {" + args + "}); } catch (e) { return e.message; }")
        assert "Workspace changed" in stale, stale
        assert "Workspace changed" in call("try { await native('aiCancel', {workspaceId: a}); } catch(e) {return e.message}")
        assert "Workspace changed" in call("try { await native('actionWrite', {workspaceId: a}); } catch(e) {return e.message}")
        release[1].set()
        call("window.finishPick()")
        wait("document.querySelector('#ai-selection input')?.value === 'independent.md'")
        assert call("return document.querySelector('#ai-results').textContent.includes('Native A suggestion')") is False
        assert fragments == [0, 6000], fragments
        assert records[0].read_bytes() == saved
        assert sorted(p.relative_to(b / "LocalNotesData").as_posix() for p in (b / "LocalNotesData").rglob("*.json")) == ["workspace.json"]
        print("PASS native same/invalid directory outcomes, AppKit sheet progress, native commit before JS reply, URLSession cancellation, stale send/cancel/write rejection and A/B readback")
    finally:
        for gate in release:
            gate.set()
        app.terminate()
        app.wait(timeout=10)
        server.shutdown()
        server.server_close()
