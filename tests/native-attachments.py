#!/usr/bin/env python3
"""Exercise the packaged editor with real WKWebView paste and drop events.

Run after npm run build:mac with --output pointing to a new directory.
The generated app has its own identity, does not register the global shortcut,
and uses named pasteboards only. NSWorkspace is directed to a private PDFKit
receiver so the test never opens a user's default document viewer.
"""
import argparse
import hashlib
import importlib.util
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import time
import uuid

sys.dont_write_bytecode = True
parser = argparse.ArgumentParser()
parser.add_argument('--output', required=True)
parser.add_argument('--build-only', action='store_true')
args = parser.parse_args()
out = Path(args.output).resolve()
out.mkdir(parents=True, exist_ok=False)
spec = importlib.util.spec_from_file_location('probe', Path(__file__).with_name('native-candidate-review.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m.OUT = out
m.APP = out / 'Attachments.app'
root, private, external = [out / name for name in ('Sync', 'Private', 'External')]
for folder in [root, private, external]:
    folder.mkdir()
bundle = 'dev.localnotes.attachment.test' + uuid.uuid4().hex

drag=r'''
final class TestDrag: NSObject, NSDraggingInfo {
    let draggingPasteboard = NSPasteboard.withUniqueName()
    var draggingDestinationWindow: NSWindow?
    let draggingSourceOperationMask: NSDragOperation = .copy
    var draggingLocation = NSPoint.zero
    var draggedImageLocation: NSPoint { draggingLocation }
    var draggedImage: NSImage? { nil }
    var draggingSource: Any? { nil }
    var draggingSequenceNumber = Int.random(in: 1...100000)
    var draggingFormation: NSDraggingFormation = .none
    var animatesToDestination = false
    var numberOfValidItemsForDrop = 1
    var springLoadingHighlight: NSSpringLoadingHighlight = .none
    func resetSpringLoading() {}
    func slideDraggedImage(to screenPoint: NSPoint) {}
    override func namesOfPromisedFilesDropped(atDestination dropDestination: URL) -> [String]? { nil }
    func enumerateDraggingItems(options enumOpts: NSDraggingItemEnumerationOptions = [], for view: NSView?, classes classArray: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey : Any] = [:], using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {
        var stop: ObjCBool = false
        for (idx,item) in (draggingPasteboard.readObjects(forClasses: classArray, options:searchOptions) ?? []).enumerated() {
            if let writer = item as? NSPasteboardWriting { block(NSDraggingItem(pasteboardWriter:writer),idx,&stop) }
        }
    }
}
var testDrag = TestDrag()
let screenshotBoard = NSPasteboard.withUniqueName()
func openTestPDF(_ url:URL) -> Bool {
    let config = NSWorkspace.OpenConfiguration()
    config.activates = false
    NSWorkspace.shared.open([url], withApplicationAt: reviewProbe.directory.appendingPathComponent("Receiver.app"),configuration:config) { _, error in
        if let error { print(error) }
    }
    return true
}
'''
commands=r'''
                guard let self else {return}
                let web=self.web!
                func respond(_ value:Any) {
                    try! JSONSerialization.data(withJSONObject:["ok":true,"value":value]).write(to:reviewProbe.directory.appendingPathComponent("response.json"),options:.atomic)
                }
                if script == ":snapshot" {
                    web.takeSnapshot(with:nil) { image,error in
                        if let tiff=image?.tiffRepresentation,let png=NSBitmapImageRep(data:tiff)?.representation(using:.png,properties:[:]) {
                            try! png.write(to:reviewProbe.directory.appendingPathComponent("snapshot.png"));respond(true)
                        } else {respond(false)}
                    }
                    return
                }
                if script == ":paste" {
                    let data=try! Data(contentsOf:reviewProbe.directory.appendingPathComponent("External/screen.png"))
                    screenshotBoard.clearContents()
                    precondition(screenshotBoard.setData(data,forType:.png))
                    let selector = NSSelectorFromString("readSelectionFromPasteboard:")
                    let capable = web.responds(to:selector)
                    var ok = false
                    if capable {
                        typealias Read = @convention(c) (AnyObject, Selector, NSPasteboard) -> Bool
                        ok = unsafeBitCast(web.method(for:selector),to:Read.self)(web,selector,screenshotBoard)
                    }
                    respond(ok)
                    return
                }
                if script.hasPrefix(":enter ") {
                    let args=script.components(separatedBy:" ")
                    testDrag.draggingPasteboard.releaseGlobally()
                    testDrag=TestDrag()
                    testDrag.draggingDestinationWindow=self.window
                    let point=NSPoint(x:Double(args[2])!,y:Double(args[3])!)
                    testDrag.draggingLocation=web.convert(NSPoint(x:point.x,y:web.isFlipped ? point.y : web.bounds.height-point.y),to:nil)
                    let url=reviewProbe.directory.appendingPathComponent("External/"+args[1])
                    precondition(testDrag.draggingPasteboard.writeObjects([url as NSURL]))
                    respond(web.draggingEntered(testDrag).rawValue);return
                }
                if script == ":update" {respond(web.draggingUpdated(testDrag).rawValue);return}
                if script == ":drop" {
                    let prepare=web.prepareForDragOperation(testDrag)
                    let performed=web.performDragOperation(testDrag)
                    web.concludeDragOperation(testDrag)
                    respond([prepare,performed]);return
                }
                if script == ":cleanup" {
                    testDrag.draggingPasteboard.releaseGlobally()
                    screenshotBoard.releaseGlobally()
                    respond(true);return
                }
                let wrapped ='''


def instrument(s):
    s=s.replace('final class App: ', drag+'\nfinal class App: ').replace('let wrapped =',commands)
    s=s.replace('self?.web.evaluateJavaScript(wrapped','self.web.evaluateJavaScript(wrapped')
    s=s.replace('if !capture.register()', 'if false').replace('NSApp.activate(ignoringOtherApps:true)','_ = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Isolated attachment checks")')
    dispatch = '{ NSWorkspace.shared.open(url) }'
    assert dispatch in s
    s=s.replace(dispatch, '{ openTestPDF(url) }')
    assert 'capture.register()' not in s and dispatch not in s
    return s


def build():
    m.build(instrument,bundle_id=bundle)
    receiver=out/'Receiver.app/Contents/MacOS/Receiver';receiver.parent.mkdir(parents=True,exist_ok=True)
    (receiver.parents[1]/'Info.plist').write_bytes(plistlib.dumps(dict(CFBundleName='LocalNotesTestReceiver',CFBundleExecutable='Receiver',CFBundleIdentifier=bundle+'.receiver',CFBundlePackageType='APPL',LSUIElement=True,CFBundleDocumentTypes=[dict(CFBundleTypeRole='Viewer',LSItemContentTypes=['com.adobe.pdf'])])))
    (out/'Receiver.swift').write_text(r'''
import Cocoa
import PDFKit
class Receiver:NSObject,NSApplicationDelegate {
    func application(_ application:NSApplication,open urls:[URL]) {
        guard let url=urls.first, let doc=PDFDocument(url:url), doc.pageCount == 1 else {exit(1)}
        try! Data(contentsOf:url).write(to:Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("received.pdf"),options:.atomic)
        exit(0)
    }
}
let app=NSApplication.shared;let receiver=Receiver();app.delegate=receiver
_ = Timer.scheduledTimer(withTimeInterval:10,repeats:false){ _ in exit(2) }
app.run()
''')
    subprocess.run(['swiftc','-module-cache-path','build/swift-cache',str(out/'Receiver.swift'),'-o',str(receiver)],check=True)
    subprocess.run(['codesign','--force','--deep','--sign','-',str(receiver.parents[2])],check=True)
    (out/'Fixtures.swift').write_text(r'''import CoreGraphics
import Foundation
let url = URL(fileURLWithPath:CommandLine.arguments[1])
var box=CGRect(x:0,y:0,width:450,height:270)
for number in 1...2 {
    let path=url.appendingPathComponent("brief-\(number).pdf")
    let c=CGContext(path as CFURL,mediaBox:&box,nil)!
    c.beginPDFPage(nil)
    c.setFillColor(CGColor(red:0.2,green:CGFloat(number)*0.3,blue:0.6,alpha:1))
    c.fill(CGRect(x:30,y:50,width:CGFloat(number)*130,height:90))
    c.endPDFPage();c.closePDF()
}
''')
    subprocess.run(['swiftc', '-module-cache-path', 'build/swift-cache', str(out/'Fixtures.swift'),
                    '-o', str(out/'Fixtures')], check=True)
    subprocess.run([str(out/'Fixtures'), str(out)], check=True)


build()
if args.build_only:
    sys.exit()

c = m.command


def wait(expression,timeout=10):
    start=time.time()
    while time.time()-start<timeout:
        if c('return '+expression): return
        time.sleep(.12)
    raise AssertionError('timeout '+expression+' '+str(c("return document.body.innerText.slice(-600)")))


def launch(path):
    global process
    env={**os.environ,'LOCAL_NOTES_TEST_ROOT':str(root),'LOCAL_NOTES_TEST_PRIVATE':str(private),'REVIEW_PROBE':str(out)}
    process=subprocess.Popen([str(m.APP/'Contents/MacOS/LocalNotes')],env=env,stdout=open(out/'app.log','a'),stderr=subprocess.STDOUT)
    wait("!!document.querySelector('nav [data-view=recent].active')",24)
    c("if (document.documentElement.classList.contains('notes-only')) document.querySelector('#show-workspace').click()")
    wait("!document.documentElement.classList.contains('notes-only')")
    c("""window.q=s=>document.querySelector(s);q('[data-view=notes]').click()""")
    wait("""!!q('#items .card')""")
    c("q('#items [data-path=\""+path+"\"]').click()")
    wait("!q('#reading').hidden && !q('#editor').hidden")
    c("""window.events=[];for(const type of ['dragenter','dragover','drop','paste'])q('#body').addEventListener(type,e=>events.push([type,e.isTrusted,[...(e.dataTransfer||e.clipboardData).files].map(f=>[f.name,f.size]),e.defaultPrevented]));window.pos=()=>{const n=q('#body');n.focus();n.setSelectionRange(n.value.length,n.value.length);const r=n.getBoundingClientRect();return [r.x+40,r.y+21]};""")


def close():
    if process.poll() is None:
        try:c(':cleanup')
        finally:process.terminate();process.wait(timeout=7)


def snap(name):
    assert c(':snapshot')
    shutil.copyfile(out/'snapshot.png',out/name)


def drop(name):
    x,y=c("return pos()")
    c(f':enter {name} {x} {y}')
    wait("events.at(-1)?.[0]==='dragenter'")
    c(':update')
    wait("events.at(-1)?.[0]==='dragover'")
    assert c(':drop') == [True, True]
    wait("events.at(-1)?.[0]==='drop'")
    print('events', c('return events'))


def await_copies(n):
    wait("q('#body').value.split('Attachments/').length==="+str(n+1))
    wait("q('#save-state').textContent.includes('已保存到本地')")


def saved(n):
    await_copies(n)
    text=(root/'reference.md').read_text()
    assert text.count('Attachments/') == n, text
    return text


def verify(text,src,folder):
    refs=re.findall(r'\]\(((?:\.\./)*Attachments/[a-f0-9]{64}\.\w+)\)',text)
    assert len(refs) == len(src)
    for ref, data in zip(refs,src):
        assert (folder/ref).resolve().parent==root/'Attachments'
        actual=(folder/ref).read_bytes()
        assert actual == data, (ref,len(actual),len(data))
        print(ref,len(data),hashlib.sha256(actual).hexdigest())


original = '# 春季展览 · 布展记录\n\n[展览主页](https://example.org/event)\n\n保留入口处的导览图，附上两版场地图。\n\n'
(root/'reference.md').write_text(original)
process=None
try:
    launch('reference.md')
    print('launched')
    snap('before.png')
    img=(out/'before.png').read_bytes();(external/'screen.png').write_bytes(img)
    c("q('#mode').click();pos()")
    assert c(':paste'), 'WKWebView declined the private pasteboard'
    wait("events.some(e=>e[0]==='paste' && e[1] && e[3])")
    print('paste result',c("return [events,q('#body').value]"))
    await_copies(1)
    snap('edit.png')
    (root/'Attachments').rename(root/'copies')
    (root/'Attachments').write_text('not a directory')
    text=(root/'reference.md').read_bytes()
    drop('screen.png')
    wait("!!q('.attachment-status button')")
    assert c("return q('#save-state').hidden")
    snap('failure.png')
    assert (root/'reference.md').read_bytes() == text
    (external/'screen.png').unlink()
    (root/'Attachments').unlink()
    (root/'copies').rename(root/'Attachments')
    c("q('.attachment-status button').click()")
    text=saved(2)
    verify(text,[img,img],root)
    c("q('#mode').click()")
    wait("q('#reading').querySelectorAll('img').length===2 && [...q('#reading').querySelectorAll('img')].every(i=>i.naturalWidth>0)")
    snap('retry.png')
    assert c("return events.some(e=>e[0]==='drop' && e[1] && e[3])")
    c("q('#mode').click()")
    print('PASS trusted paste and image drop, copy failure and retry')
    pdfs=[(out/('brief-'+str(idx)+'.pdf')).read_bytes() for idx in [1,2]]
    for idx, data in enumerate(pdfs):
        (external/'brief.pdf').write_bytes(data)
        drop('brief.pdf')
        assert c("return events.filter(e=>e[0]==='drop' && e[1] && e[3]).length")==idx+2
        saved(3+idx)
    (external/'brief.pdf').unlink()
    text=saved(4)
    verify(text,[img,img]+pdfs,root)
    c("q('#mode').click()")
    wait("q('#reading img')?.naturalWidth>0")
    snap('reading.png')
    c("q('#note-reference-open').click();q('#note-info-open').click()")
    wait("!!q('#rename') && q('#rename').offsetWidth>0")
    c("q('#rename').click()")
    wait("!!q('#note-location')")
    c("let n=q('#note-location');n.value='归档/春季/现场.md';n.dispatchEvent(new Event('input',{bubbles:true}));q('#note-task-drawer .primary').click()")
    wait("!q('#note-task-drawer').open && q('#reading img')?.naturalWidth>0")
    path='归档/春季/现场.md'
    assert not (root/'reference.md').exists()
    moved=(root/path).read_text()
    assert moved == text.replace('](Attachments/','](../../Attachments/')
    verify(moved,[img,img]+pdfs,(root/path).parent)
    close()
    launch(path)
    wait("q('#reading img')?.naturalWidth>0")
    assert c("return q('#reading a').href") == 'https://example.org/event'
    snap('reopened.png')
    for idx, data in enumerate(pdfs):
        dest=out/'received.pdf';dest.unlink(missing_ok=True)
        c("q('#reading').querySelectorAll('[data-attachment]')["+str(idx+2)+"].click()")
        for _ in range(60):
            if dest.exists():break
            time.sleep(.2)
        assert dest.read_bytes() == data
        print('PASS open PDF',idx+1)
    print('PASS move, reload, images and PDFs')
finally:
    if process:
        close()
