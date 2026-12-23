#!/usr/bin/env python3
"""Exercise packaged WKWebViews and a separate, synthetic frontmost Mac app.

The test copy adds a command channel. An independent process checks real hotkey
registration. Carbon and keyboard events are dispatched in-process, so running
this test requires neither global keyboard injection nor Accessibility access.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import time
import uuid

sys.dont_write_bytecode = True
parser = argparse.ArgumentParser()
parser.add_argument('--output', required=True)
parser.add_argument('--no-activation', action='store_true', help='Skip cross-app focus assertions on a locked desktop')
args = parser.parse_args()
out = Path(args.output).resolve()
out.mkdir(parents=True, exist_ok=False)
for folder in ['Sync', 'Other', 'Private', 'Recovery']:
    (out/folder).mkdir()
spec = importlib.util.spec_from_file_location('probe', Path(__file__).with_name('native-candidate-review.py'))
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)
probe.OUT = out
probe.APP = out/'QuickCapture.app'
bundle = 'dev.localnotes.capture.test' + uuid.uuid4().hex
helper = out/'CaptureOrigin.app/Contents/MacOS/CaptureOrigin'
helper.parent.mkdir(parents=True)
(helper.parents[1]/'Info.plist').write_bytes(plistlib.dumps(dict(
    CFBundleIdentifier=bundle+'.origin', CFBundleExecutable=helper.name,
    CFBundleName=helper.name, CFBundlePackageType='APPL')))
(out/'Origin.swift').write_text(r'''
import Cocoa
import Carbon
let app = NSApplication.shared
if CommandLine.arguments.count > 1 {
    var shortcut: EventHotKeyRef?
    let status = RegisterEventHotKey(UInt32(kVK_ANSI_N), UInt32(controlKey | optionKey | cmdKey),
        EventHotKeyID(signature: 0x54455354, id: 1), GetApplicationEventTarget(), UInt32(kEventHotKeyExclusive), &shortcut)
    if let shortcut { UnregisterEventHotKey(shortcut) }
    print(status == noErr ? "available" : status == eventHotKeyExistsErr ? "occupied" : "error \(status)")
    exit(0)
}
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect:NSRect(x:0,y:0,width:560,height:380),styleMask:[.titled],backing:.buffered,defer:false)
window.title = "Synthetic capture origin"
window.center()
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps:true)
app.run()
''')
subprocess.run(['swiftc', '-module-cache-path', 'build/swift-cache', str(out/'Origin.swift'), '-o', str(helper)], check=True)
subprocess.run(['codesign', '--force', '--deep', '--sign', '-', str(helper.parents[2])], check=True)


def instrument(source):
    # Use only local AppKit/Carbon events directed at the test application's own queue.
    instructions = r'''
                guard let self else { return }
                let origin = NSRunningApplication(processIdentifier: Int32(ProcessInfo.processInfo.environment["ORIGIN_PID"]!)!)
                var reply: Any = true
                switch script {
                case ":origin": origin?.activate(options:[])
                case ":hide": self.capture.panel.performClose(nil)
                case ":loads": reply = self.panelLoads
                case ":restartPanel":
                    self.webViewWebContentProcessDidTerminate(self.capture.web)
                    reply = "simulated termination callback with real reload"
                case ":state":
                    let receiver = self.capture.panel.firstResponder as? NSView
                    reply = ["webFocus":receiver?.isDescendant(of:self.capture.web) == true,
                             "origin":origin?.isActive == true, "active":NSApp.isActive, "main":self.window.isVisible,
                             "visible":self.capture.panel.isVisible, "key":self.capture.panel.isKeyWindow]
                case ":shortcut":
                    var event: EventRef?
                    var id = EventHotKeyID(signature: 0x4C4E5143, id: 1)
                    precondition(CreateEvent(nil, OSType(kEventClassKeyboard), UInt32(kEventHotKeyPressed),
                                             GetCurrentEventTime(), 0, &event) == noErr)
                    precondition(SetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                                   MemoryLayout<EventHotKeyID>.size, &id) == noErr)
                    precondition(SendEventToEventTarget(event, GetApplicationEventTarget()) == noErr)
                    ReleaseEvent(event)
                case ":close": self.window.performClose(nil)
                case ":reopen":
                    NSApp.activate(ignoringOtherApps:true)
                    _ = self.applicationShouldHandleReopen(NSApp, hasVisibleWindows: false)
                case ":save", ":quit", ":search", ":escape", ":typeS":
                    let (characters, code) = [":typeS":("S",1), ":save":("\r",36), ":quit":("q",12), ":search":("k",40), ":escape":("\u{1b}",53)][script]!
                    let window = self.capture.panel.isVisible ? self.capture.panel : self.window!
                    for type in [NSEvent.EventType.keyDown, .keyUp] {
                        let event = NSEvent.keyEvent(with:type, location:.zero, modifierFlags:[":escape", ":typeS"].contains(script) ? [] : [.command],
                            timestamp:ProcessInfo.processInfo.systemUptime, windowNumber:window.windowNumber, context:nil,
                            characters:characters, charactersIgnoringModifiers:characters, isARepeat:false, keyCode:UInt16(code))!
                        NSApp.postEvent(event, atStart:false)
                    }
                default: break
                }
                if script.hasPrefix(":") {
                    let data = try! JSONSerialization.data(withJSONObject:["ok":true,"value":reply])
                    try! data.write(to: reviewProbe.directory.appendingPathComponent("response.json"), options:.atomic)
                    return
                }
                let inPanel = script.hasPrefix("/*panel*/")
                let wrapped ='''
    if args.no_activation:
        # Never return focus to an unrelated application on a locked desktop.
        source = source.replace('let origin = NSWorkspace.shared.frontmostApplication', 'let origin: NSRunningApplication? = nil')
    source = source.replace('func webView(_ webView: WKWebView, didFinish', 'var panelLoads = 0; func webView(_ webView: WKWebView, didFinish').replace(
        'capture.loaded()', 'self.panelLoads += 1; capture.loaded()')
    return source.replace('let wrapped =', instructions).replace(
        'Timer.scheduledTimer(withTimeInterval: 0.05', '_ = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Native capture checks"); Timer.scheduledTimer(withTimeInterval: 0.05').replace(
        'self?.web.evaluateJavaScript(wrapped', '(inPanel ? self.capture.web : self.web!).evaluateJavaScript(wrapped')


probe.build(instrument, bundle_id=bundle)
command = probe.command


def registration():
    return subprocess.check_output([str(helper), 'probe'], text=True).strip()


def panel(script):
    return command('/*panel*/' + script)


def wait(check, message):
    for _ in range(30):
        if check():
            return
        time.sleep(.05)
    raise AssertionError(message + ' ' + str(command(':state')))


def state(**expected):
    def matches():
        current = command(':state')
        return all(current[key] == value for key, value in expected.items())
    wait(matches, str(expected))


def open_capture(value):
    if args.no_activation:
        if command(':state')['visible']:
            command(':hide')
        state(visible=False)
    else:
        command(':origin')
        state(origin=True, visible=False)
    command(':shortcut')
    if args.no_activation:
        state(visible=True, webFocus=True)
    else:
        state(key=True, active=True, webFocus=True)
    wait(lambda: panel('return document.activeElement?.id') == 'capture-body', 'body not focused')
    assert panel('return document.activeElement.value') == value


def type_body(value, expected=None):
    assert panel('return document.execCommand("insertText", false, ' + json.dumps(value) + ')')
    assert panel('return document.activeElement.value') == (expected or value)


def hold_reply(*, skip_workspace=False):
    panel("""
        const deliver = window.nativeReply;
        window.resume = null;
        window.nativeReply = (id, result) => {
            if (skipWorkspace && result.workspaceId) return deliver(id, result);
            window.nativeReply = deliver;
            window.resume = () => deliver(id, result);
        };
    """.replace('skipWorkspace', json.dumps(skip_workspace)))


def interrupted_panel():
    # A test-only marker ensures the old document really went away.
    panel("window.beforeExit = true")
    loads = command(':loads')
    mode = command(':restartPanel')
    wait(lambda: command(':loads') > loads, 'panel failed to reload')
    wait(lambda: panel('return !window.beforeExit && typeof window.presentCapture === "function"'), 'no new panel')
    print('Panel restart:', mode)


def launch(directory, *, app=probe.APP, private='Private'):
    global process
    process = subprocess.Popen([str(app/'Contents/MacOS/LocalNotes')], env={
        **os.environ, 'LOCAL_NOTES_TEST_ROOT':str(out/directory), 'LOCAL_NOTES_TEST_PRIVATE':str(out/private),
        'REVIEW_PROBE':str(out), 'ORIGIN_PID':str(origin.pid if origin else -1)
    }, stdout=log, stderr=subprocess.STDOUT)
    probe.wait("!!document.querySelector('#new') && typeof window.releaseQuickCapture === 'function'")
    probe.command("if (document.documentElement.classList.contains('notes-only')) document.querySelector('#show-workspace').click()")
    probe.wait("!document.documentElement.classList.contains('notes-only')")
    assert registration() == 'occupied'


def quit_app():
    command(':quit')
    assert process.wait(timeout=12) == 0
    assert registration() == 'available'


assert registration() == 'available', 'Shortcut already reserved. No test app launched.'
log = (out/'app.log').open('w')
origin = None if args.no_activation else subprocess.Popen([str(helper)], stdout=log, stderr=subprocess.STDOUT)
process = None
try:
    launch('Sync')
    command(':search')
    probe.wait("document.activeElement.id === 'global-search-input'")
    command(':escape')
    probe.wait("!document.querySelector('#global-search').open")
    command("document.querySelector('nav [data-view=notes]').click()")
    probe.wait("!!document.querySelector('#library-recent')")
    command("document.querySelector('#library-recent').click()")
    command("addEventListener('reference-change', e => { if(e.detail) window.captured = e.detail; })")
    wait(lambda: command(':loads') > 0, 'panel page did not load')
    if not args.no_activation:
        command(':origin')
        state(origin=True, visible=False)
    hold_reply()
    command(':shortcut')
    wait(lambda: panel('return !!window.resume'), 'workspace reply was not held')
    before = command(':state')
    panel('window.resume()')
    state(visible=True, webFocus=True)
    print('Visible and ready:', command(':state'))
    assert panel('return document.activeElement.id') == 'capture-body'
    command(':typeS')
    wait(lambda: panel("return document.activeElement.value === 'S'"), 'first character was lost')
    type_body('ynthetic Alpha', expected='Synthetic Alpha')
    if args.no_activation:
        command(':hide')
    else:
        command(':origin')
        state(origin=True)
    state(visible=False)
    interrupted_panel()
    after = command(':state')
    print('Waiting for workspace:', before, 'After hidden restart:', after)
    assert not before['visible'] and not before['key'], 'Panel appeared before workspace recovery'
    assert not after['visible'] and not after['key'], 'Hidden draft appeared after WebKit restart'
    if not args.no_activation:
        command(':origin')
        state(origin=True)
    hold_reply(skip_workspace=True)
    command(':shortcut')
    wait(lambda: panel('return !!window.resume'), 'draft read reply was not held')
    state(visible=False, key=False)
    panel('window.resume()')
    state(visible=True, webFocus=True)
    if not args.no_activation:
        state(key=True, active=True)
    assert panel('return document.activeElement.value') == 'Synthetic Alpha'
    print('PASS hidden during workspace and draft reads, first AppKit character, hidden restart, explicit resume')
    assert not list((out/'Sync').rglob('*.md'))
    command(':save')
    state(visible=False) if args.no_activation else state(origin=True, visible=False)
    notes = list((out/'Sync').rglob('*.md'))
    assert len(notes) == 1 and notes[0].read_text() == '# 无标题\n\nSynthetic Alpha'
    probe.wait('!!window.captured')
    assert command('return window.captured.path') == str(notes[0].relative_to(out/'Sync'))
    probe.wait("document.querySelector('#items [data-path]')?.dataset.path === window.captured.path")
    assert command("return [...document.querySelectorAll('#items [data-path]')].filter(el => el.dataset.path === window.captured.path).length") == 1
    print('PASS registered, search, panel, DOM focus, resume, Command-Return, single Note and refresh')
    print('SKIP cross-application activation and focus return' if args.no_activation else 'PASS cross-application activation and focus return')
    open_capture('')
    type_body('Transfer')
    if args.no_activation:
        command(':hide')
    command(':reopen')
    state(visible=False)
    command("document.querySelector('#new').click()")
    probe.wait("document.querySelector('#capture-body')?.value === 'Transfer'")
    command(':close')
    probe.wait("!!document.querySelector('#task-leave-decision')")
    command("Array.from(document.querySelectorAll('#task-leave-decision button')).find(b=>b.textContent.includes('继续编辑')).click()")
    probe.wait("!document.querySelector('#task-leave-decision')")
    open_capture('Transfer')
    assert command("return !document.querySelector('#note-task-drawer').open")
    command(':save')
    state(visible=False) if args.no_activation else state(origin=True, visible=False)
    command(':reopen')
    command("document.querySelector('nav [data-view=recent]').click()")
    probe.wait("!!document.querySelector('#today-sidebar button')")
    command("document.querySelector('#today-sidebar button').click()")
    probe.wait("!!document.querySelector('nav [data-view=actions].active')")
    command(':reopen')
    assert command("return !!document.querySelector('nav [data-view=actions].active')")
    command(':close')
    state(main=False)
    command(':reopen')
    state(main=True)
    probe.wait("!!document.querySelector('nav [data-view=recent].active') && !!document.querySelector('#today-sidebar button') && !!document.querySelector('#items [data-path]')")
    print('PASS visible reopen preserves All Actions, closed main reopens on Recent Notes beside Today')
    command(':close')
    state(main=False)
    assert registration() == 'occupied'
    open_capture('')
    type_body('Private draft')
    quit_app()
    print('PASS drawer handoff both ways, cancel main close, capture after close, Command-Q releases shortcut')
    # Give another Mac profile the exact same workspace, including its ID.
    other = out/'OtherProfile.app'
    shutil.copytree(probe.APP, other)
    info = other/'Contents/Info.plist'
    metadata = plistlib.loads(info.read_bytes())
    metadata['CFBundleIdentifier'] = bundle + '.second'
    info.write_bytes(plistlib.dumps(metadata))
    subprocess.run(['codesign', '--force', '--deep', '--sign', '-', str(other)], check=True)
    launch('Sync', app=other, private='OtherPrivate')
    open_capture('')
    quit_app()
    assert all(b'Private draft' not in file.read_bytes() for file in (out/'Sync').rglob('*') if file.is_file())
    print('PASS same workspace stays blank in a distinct app profile and contains no draft text')
    launch('Other')
    open_capture('')
    quit_app()
    launch('Sync')
    open_capture('Private draft')
    quit_app()
    assert len(list((out/'Sync').rglob('*.md'))) == 2
    assert not list((out/'Other').rglob('*.md'))
    print('PASS isolated private recovery after restart and workspace change')

    launch('Recovery')
    open_capture('')
    type_body('Submitted A')
    notes = out/'Recovery/Notes'
    notes.write_text('Block the parent directory')
    command(':save')
    wait(lambda: panel("return document.querySelector('[role=status]').dataset.state === 'failed'"), 'missing failure')
    assert panel('return document.querySelector("#capture-body").value') == 'Submitted A'
    assert notes.read_text() == 'Block the parent directory'
    notes.unlink()
    hold_reply()
    panel("const button = document.querySelector('button[type=submit]'); button.click(); button.click()")
    wait(lambda: panel('return !!window.resume'), 'create reply was not held')
    files = list(notes.glob('*.md'))
    assert len(files) == 1 and files[0].read_text() == '# 无标题\n\nSubmitted A'
    panel("document.querySelector('#capture-body').select()")
    type_body('Later B')
    command(':hide')
    interrupted_panel()
    state(visible=False)
    open_capture('Later B')
    command(':save')
    wait(lambda: not command(':state')['visible'] or panel("return document.querySelector('[role=status]').dataset.state === 'failed'"), 'no result')
    if command(':state')['visible']:
        raise AssertionError(panel("return document.querySelector('[role=status]').textContent"))
    assert sorted(f.read_text() for f in notes.glob('*.md')) == ['# 无标题\n\nLater B', '# 无标题\n\nSubmitted A']
    print('PASS failed create, double click, lost reply, reload, save B to a new target without touching A')

    open_capture('')
    type_body('Submitted C')
    hold_reply()
    command(':save')
    wait(lambda: panel('return !!window.resume'), 'create reply was not held')
    panel("document.querySelector('#capture-body').select()")
    type_body('Later D')
    panel('window.resume()')
    wait(lambda: panel("return !document.querySelector('button[type=submit]').disabled"), 'save still pending')
    state(visible=True)
    assert panel('return document.querySelector("#capture-body").value') == 'Later D'
    command(':save')
    state(visible=False)
    assert sorted(f.read_text() for f in notes.glob('*.md')) == [
        '# 无标题\n\nLater B', '# 无标题\n\nLater D', '# 无标题\n\nSubmitted A', '# 无标题\n\nSubmitted C']
    open_capture('')
    type_body('Lost receipt')
    hold_reply()
    command(':save')
    wait(lambda: panel('return !!window.resume'), 'create reply was not held')
    saved = next(f for f in notes.glob('*.md') if f.read_text().endswith('Lost receipt'))
    command(':hide')
    interrupted_panel()
    open_capture('')
    quit_app()
    saved.rename(notes/'moved.md')
    launch('Recovery')
    open_capture('')
    quit_app()
    assert not saved.exists() and len(list(notes.glob('*.md'))) == 5
    print('PASS verified draft stays cleared across a blank exit, file move and restart')
    print('PASS delayed successful reply retains later input, next capture is blank')
finally:
    for child in [process, origin]:
        if child and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
    log.close()
