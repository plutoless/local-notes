import Foundation
import CryptoKit
import ImageIO
import UniformTypeIdentifiers

// Synchronized JSON and immutable revisions are the authoritative action storage.
final class ActionStorage {
    let root: URL
    let privateRoot: URL
    let fm = FileManager.default
    var data: URL { root.appendingPathComponent("LocalNotesData") }
    init(root: URL, privateRoot: URL) { self.root = root.resolvingSymlinksInPath(); self.privateRoot = privateRoot }

    func directory(_ url: URL) throws {
        let base = root.resolvingSymlinksInPath().path
        var cursor = url
        while cursor.path.count > root.path.count {
            if (try? cursor.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true { throw failure("Symbolic links are not supported in action storage") }
            cursor.deleteLastPathComponent()
        }
        guard url.resolvingSymlinksInPath().path.hasPrefix(base + "/") else { throw failure("Invalid action storage path") }
        try fm.createDirectory(at: url, withIntermediateDirectories: true)
    }
    func workspace() throws -> String {
        var isDirectory: ObjCBool = false
        guard fm.fileExists(atPath: root.path, isDirectory: &isDirectory), isDirectory.boolValue, fm.isReadableFile(atPath: root.path) else { throw failure("Workspace directory unavailable") }
        try directory(data)
        let file = data.appendingPathComponent("workspace.json")
        if !fm.fileExists(atPath: file.path) {
            let object: [String: Any] = ["formatVersion": 1, "workspaceId": UUID().uuidString.lowercased()]
            let bytes = try JSONSerialization.data(withJSONObject: object)
            try bytes.write(to: file, options: .withoutOverwriting)
        }
        guard (try file.resourceValues(forKeys: [.isSymbolicLinkKey])).isSymbolicLink != true,
              let object = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any],
              object["formatVersion"] as? Int == 1, let id = object["workspaceId"] as? String, UUID(uuidString: id) != nil else { throw failure("Invalid workspace metadata") }
        return id
    }
    func file(_ path: String) throws -> URL {
        let pattern = "^((?:actions|initiatives|topics|candidates)/[a-fA-F0-9-]{36}|revisions/[a-fA-F0-9-]{36}/[a-fA-F0-9-]{36})\\.json$"
        guard path.range(of: pattern, options: .regularExpression) != nil else { throw failure("Invalid action record path") }
        let url = data.appendingPathComponent(path)
        try directory(url.deletingLastPathComponent())
        if (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true { throw failure("Symbolic links are not supported") }
        return url
    }
    // Include nested incoming copies just as recovery does. Stop if the
    // directory cannot be fully enumerated while checking the reviewed head.
    private func recordFiles(in directory: URL) throws -> [URL] {
        var failureToRead: Error?
        guard let entries = fm.enumerator(at: directory, includingPropertiesForKeys: [.isSymbolicLinkKey],
            errorHandler: { _, error in failureToRead = error; return false }) else {
            throw failure("Record directory unavailable")
        }
        var files = [URL]()
        for case let file as URL in entries {
            if try file.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == true {
                entries.skipDescendants()
                continue
            }
            if file.pathExtension == "json" { files.append(file) }
        }
        if let error = failureToRead { throw error }
        return files
    }
    // The current file and index can lag a committed revision. Verify the sole
    // tip from immutable history while local revision writers share this lock.
    private func reviewedHead(_ expected: String, at url: URL, workspace: String, text: String, entityType: String?) throws -> Bool {
        let directory = url.deletingLastPathComponent()
        let id = directory.lastPathComponent
        guard let next = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let type = next["entityType"] as? String, ["action", "initiative", "candidate"].contains(type),
              type == entityType, next["revision"] as? String == url.deletingPathExtension().lastPathComponent,
              next["workspaceId"] as? String == workspace, next["entityId"] as? String == id,
              next["parents"] as? [String] == [expected] else { return false }
        let current = try file("\(type)s/\(id).json")
        guard let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: current)) as? [String: Any],
              saved["revision"] as? String == expected else { return false }
        var records = [String: NSDictionary](), parents = [String: [String]](), children = [String: Int]()
        for url in try recordFiles(in: directory) {
            guard let record = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any],
                  record["workspaceId"] as? String == workspace, record["entityType"] as? String == type,
                  record["entityId"] as? String == id, let revision = record["revision"] as? String,
                  let ancestors = record["parents"] as? [String] else { return false }
            if let prior = records[revision] {
                guard prior.isEqual(to: record) else { return false }
                continue
            }
            records[revision] = record as NSDictionary
            parents[revision] = ancestors
            for parent in ancestors { children[parent, default: 0] += 1 }
        }
        guard records[expected]?.isEqual(to: saved) == true else { return false }
        // Recovery recognizes renamed copies by entity ID, regardless of filename.
        for copy in try recordFiles(in: current.deletingLastPathComponent()) where copy != current {
            let value = try? JSONSerialization.jsonObject(with: Data(contentsOf: copy)) as? [String: Any]
            if value?["entityId"] as? String != id && !copy.lastPathComponent.hasPrefix(id + ".") { continue }
            guard let value, let revision = value["revision"] as? String,
                  records[revision]?.isEqual(to: value) == true else { return false }
        }
        // Remove leaves from the reviewed tip. A cycle, another tip or a
        // missing parent prevents the traversal from consuming the whole graph.
        var tips = parents.keys.filter { children[$0] == nil }
        guard tips == [expected] else { return false }
        while let tip = tips.popLast() {
            guard let ancestors = parents.removeValue(forKey: tip) else { return false }
            for parent in ancestors {
                children[parent, default: 0] -= 1
                if children[parent] == 0 { tips.append(parent) }
            }
        }
        return parents.isEmpty
    }
    private func write(_ path: String, _ text: String, workspace: String, expected: String?, entityType: String?) throws -> Bool {
        let url = try file(path)
        if path.hasPrefix("revisions/") {
            let directory = url.deletingLastPathComponent()
            let fd = open(directory.path, O_RDONLY)
            guard fd >= 0 else { throw failure("Revision directory unavailable") }
            defer { close(fd) }
            guard flock(fd, LOCK_EX) == 0 else { throw failure("Cannot lock revision directory") }
            if fm.fileExists(atPath: url.path) {
                guard try String(contentsOf: url, encoding: .utf8) == text else { throw failure("Immutable revision already exists") }
            } else {
                if let expected, (try? reviewedHead(expected, at: url, workspace: workspace, text: text, entityType: entityType)) != true { return false }
                let temporary = directory.appendingPathComponent("." + UUID().uuidString + ".tmp")
                defer { try? fm.removeItem(at: temporary) }
                try Data(text.utf8).write(to: temporary)
                let handle = try FileHandle(forWritingTo: temporary)
                try handle.synchronize(); try handle.close()
                try fm.moveItem(at: temporary, to: url)
            }
        } else { try Data(text.utf8).write(to: url, options: .atomic) }
        guard try String(contentsOf: url, encoding: .utf8) == text else { throw failure("Action write verification failed") }
        return true
    }
    var readWarnings = [[String: String]]()
    var stamps = [String: String]()
    func files(_ known: [String: String] = [:]) throws -> [String: String] {
        stamps = [:]
        readWarnings = []
        var result = [String: String]()
        for name in ["actions", "initiatives", "topics", "candidates", "revisions"] {
            let dir = data.appendingPathComponent(name)
            do { try directory(dir) } catch { readWarnings.append(["path": name + "/", "message": error.localizedDescription]); continue }
            guard let entries = fm.enumerator(atPath: dir.path) else { readWarnings.append(["path": name + "/", "message": "Record directory unavailable"]); continue }
            for case let relative as String in entries {
                let url = dir.appendingPathComponent(relative)
                if (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true { entries.skipDescendants(); continue }
                if url.pathExtension == "json" {
                    do {
                        let metadata = try url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
                        let path = name + "/" + relative
                        let stamp = "\(metadata.contentModificationDate?.timeIntervalSince1970 ?? 0):\(metadata.fileSize ?? 0)"
                        stamps[path] = stamp
                        if known[path] != stamp { result[path] = try String(contentsOf: url, encoding: .utf8) }
                    }
                    catch { readWarnings.append(["path": name + "/" + relative, "message": error.localizedDescription]) }
                }
            }
        }
        return result
    }
    func run(_ req: [String: Any]) throws -> [String: Any] {
        let id = try workspace()
        let cmd = req["cmd"] as? String ?? ""
        if cmd == "workspace" { return ["workspaceId": id, "root": root.path] }
        guard req["workspaceId"] as? String == id else { throw failure("Workspace changed; reopen the action") }
        switch cmd {
        case "captureDiscard", "capturePreview", "captureCreate", "captureVerify", "captureCarry":
            let draft = try CaptureAttachments(storage: self, workspaceId: id, notePath: req["path"] as? String ?? "")
            if cmd == "captureDiscard" { try draft.discard(); return [:] }
            if cmd == "capturePreview" {
                let file = req["file"] as? String ?? ""
                guard let mime = Self.images[(file as NSString).pathExtension] else { throw failure("不是图片附件。") }
                return ["mime": mime, "base64": try draft.read(file).base64EncodedString()]
            }
            guard let files = req["files"] as? [String] else { throw failure("无效的附件列表。") }
            if cmd == "captureCarry" {
                let target = try CaptureAttachments(storage: self, workspaceId: id, notePath: req["target"] as? String ?? "")
                try draft.carry(to: target, files: files, published: Set(req["published"] as? [String] ?? []))
            } else {
                guard let text = req["text"] as? String else { throw failure("笔记内容无效。") }
                try draft.commit(text, files: files, verifying: cmd == "captureVerify")
            }
            return [:]
        case "attachmentImport", "captureStage":
            guard let encoded = req["base64"] as? String, encoded.utf8.count <= ((Self.maxBytes + 2) / 3) * 4,
                  let bytes = Data(base64Encoded: encoded) else { throw failure("附件数据无效或超过 32 MB。") }
            let name = req["name"] as? String ?? ""
            if cmd == "captureStage" {
                let draft = try CaptureAttachments(storage: self, workspaceId: id, notePath: req["path"] as? String ?? "")
                return ["file": try draft.stage(name: name, bytes: bytes)]
            }
            return ["file": try publishAttachment(name: name, bytes: bytes)]
        case "attachmentRead":
            return try readAttachmentImage(req["file"] as? String ?? "")
        case "actionFiles": let records = try files(req["known"] as? [String: String] ?? [:]); return ["files": records, "warnings": readWarnings, "stamps": stamps]
        case "actionWrite":
            let written = try write(req["path"] as? String ?? "", req["text"] as? String ?? "",
                                    workspace: id, expected: req["expectedRevision"] as? String, entityType: req["entityType"] as? String)
            return written ? [:] : ["stale": true]
        case "actionIndex", "actionQuery":
            return try ActionIndex(privateRoot: privateRoot, workspaceId: id, entityType: req["entityType"] as? String ?? "action").run(req)
        default: throw failure("Unknown action storage command")
        }
    }
}

// The bridge only accepts bytes or a content-addressed leaf. No external path,
// note path or arbitrary URL can be used to read or open a file.
extension ActionStorage {
    private static let images = ["png":"image/png", "jpg":"image/jpeg", "jpeg":"image/jpeg",
                                 "gif":"image/gif", "webp":"image/webp", "heic":"image/heic",
                                 "tif":"image/tiff", "tiff":"image/tiff", "bmp":"image/bmp", "avif":"image/avif"]
    private static let documents = ["pdf", "txt", "rtf", "csv", "doc", "docx", "xls", "xlsx", "ppt", "pptx"]
    private static let maxBytes = 32 * 1024 * 1024

    func attachmentFilename(name: String, bytes: Data) throws -> String {
        let ext = (name as NSString).pathExtension.lowercased()
        guard !name.contains("/"), !name.contains("\\"), !name.contains("\0"),
              !bytes.isEmpty, bytes.count <= Self.maxBytes else { throw failure("附件名称无效、为空或超过 32 MB。") }
        if Self.images[ext] != nil {
            guard let image = CGImageSourceCreateWithData(bytes as CFData, nil),
                  let type = CGImageSourceGetType(image) as String?,
                  UTType(type)?.preferredMIMEType == Self.images[ext], CGImageSourceGetCount(image) > 0
            else { throw failure("图片格式无效。") }
        } else {
            guard Self.documents.contains(ext), ext != "pdf" || bytes.starts(with: "%PDF-".utf8)
            else { throw failure("不支持这种附件格式。") }
        }
        return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() + "." + ext
    }

    private var attachments: URL { root.appendingPathComponent("Attachments", isDirectory: true) }

    fileprivate func attachmentDirectory(create: Bool) throws -> Int32 {
        if create && mkdir(attachments.path, 0o755) != 0 && errno != EEXIST { throw failure("无法创建附件目录。") }
        let fd = open(attachments.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { throw failure("附件目录不可用。") }
        return fd
    }

    fileprivate static func validAttachmentLeaf(_ file: String) -> Bool {
        file.range(of: #"\A[a-f0-9]{64}\.[a-z0-9]{2,5}\z"#, options: .regularExpression) != nil
    }

    func verifiedAttachment(_ file: String, in directory: Int32) throws -> Data {
        guard Self.validAttachmentLeaf(file)
        else { throw failure("无效的附件路径。") }
        let fd = openat(directory, file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw failure("找不到附件。") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size <= Self.maxBytes,
              let bytes = try handle.read(upToCount: Self.maxBytes + 1),
              try attachmentFilename(name: file, bytes: bytes) == file else { throw failure("附件内容已改变或损坏。") }
        return bytes
    }

    func publishAttachment(name: String, bytes: Data) throws -> String {
        let file = try attachmentFilename(name: name, bytes: bytes)
        let dir = try attachmentDirectory(create: true)
        defer { close(dir) }
        try writeAttachment(bytes, file: file, in: dir)
        return file
    }

    func writeAttachment(_ bytes: Data, file: String, in dir: Int32) throws {
        guard try attachmentFilename(name: file, bytes: bytes) == file else { throw failure("无效的附件路径。") }
        // Publish only complete files. A retry can reuse an identical copy but
        // must never overwrite an existing file or follow a substituted link.
        let temporary = "." + UUID().uuidString
        let fd = openat(dir, temporary, O_CREAT | O_EXCL | O_WRONLY, 0o644)
        guard fd >= 0 else { throw failure("无法写入附件。") }
        defer { unlinkat(dir, temporary, 0) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: bytes)
        try handle.synchronize()
        try handle.close()
        guard linkat(dir, temporary, dir, file, 0) == 0 || errno == EEXIST else { throw failure("无法写入附件。") }
        guard try verifiedAttachment(file, in: dir) == bytes else { throw failure("无法核对附件副本。") }
    }

    func attachmentForOpening(_ file: String) throws -> URL {
        let dir = try attachmentDirectory(create: false)
        defer { close(dir) }
        _ = try verifiedAttachment(file, in: dir)
        return attachments.appendingPathComponent(file)
    }

    private func readAttachmentImage(_ file: String) throws -> [String: Any] {
        guard let mime = Self.images[(file as NSString).pathExtension] else { throw failure("不是图片附件。") }
        let dir = try attachmentDirectory(create: false)
        defer { close(dir) }
        let bytes = try verifiedAttachment(file, in: dir)
        return ["mime": mime, "base64": bytes.base64EncodedString()]
    }
}

// A generated Note path owns its private files, even when a new draft takes
// over the same panel. These files must outlive a rebuild of the local indexes.
private struct CaptureAttachments {
    private let note: String
    private let storage: ActionStorage
    private let owner: String

    init(storage: ActionStorage, workspaceId: String, notePath: String) throws {
        let id = String(notePath.dropFirst("Notes/note-".count).dropLast(3))
        guard UUID(uuidString: id) != nil, notePath == "Notes/note-\(id).md",
              UUID(uuidString: workspaceId) != nil else { throw failure("无效的草稿标识。") }
        self.storage = storage
        note = "note-\(id).md"
        owner = workspaceId + "-" + id
    }

    private func directory(create: Bool, missingOK: Bool = false, exclusive: Bool = false) throws -> Int32 {
        let base = storage.privateRoot.resolvingSymlinksInPath()
        let root = storage.root.path
        let pending = base.appendingPathComponent("PendingCaptures").path
        guard pending != root, !pending.hasPrefix(root + "/"), !root.hasPrefix(pending + "/")
        else { throw failure("草稿目录不能与笔记目录重叠。") }
        if create && mkdir(pending, 0o700) != 0 && errno != EEXIST { throw failure("无法创建本机草稿目录。") }
        let parent = open(pending, O_DIRECTORY | O_RDONLY | O_NOFOLLOW)
        if parent < 0 && missingOK && errno == ENOENT { return -1 }
        guard parent >= 0 else { throw failure("本机草稿目录不可用。") }
        defer { close(parent) }
        if create && mkdirat(parent, owner, 0o700) != 0 && (exclusive || errno != EEXIST) { throw failure("无法创建本机草稿。") }
        let fd = openat(parent, owner, O_DIRECTORY | O_RDONLY | O_NOFOLLOW)
        if fd < 0 && missingOK && errno == ENOENT { return -1 }
        guard fd >= 0 else { throw failure("本机草稿不可用。") }
        return fd
    }

    func stage(name: String, bytes: Data) throws -> String {
        let file = try storage.attachmentFilename(name: name, bytes: bytes)
        let fd = try directory(create: true)
        defer { close(fd) }
        try storage.writeAttachment(bytes, file: file, in: fd)
        return file
    }

    func read(_ file: String) throws -> Data {
        let fd = try directory(create: false)
        defer { close(fd) }
        return try storage.verifiedAttachment(file, in: fd)
    }

    // A receipt may arrive after this owner has acquired more private files.
    // Copy into a fresh owner and leave the old one intact until the WebView
    // has persisted its replacement key. Only verified, previously published
    // leaves can be recovered from the workspace.
    func carry(to target: CaptureAttachments, files: [String], published: Set<String>) throws {
        let destination = try target.directory(create: true, exclusive: true)
        defer { close(destination) }
        do {
            for file in files {
                let bytes: Data
                if published.contains(file) {
                    let shared = try storage.attachmentDirectory(create: false)
                    defer { close(shared) }
                    bytes = try storage.verifiedAttachment(file, in: shared)
                } else {
                    bytes = try read(file)
                }
                try storage.writeAttachment(bytes, file: file, in: destination)
            }
        } catch {
            try? target.discard()
            throw error
        }
    }

    // A literal example cannot authorize publication, even if a bridge caller
    // supplies its hash. Consume escapes and code before looking for links.
    private func checkReferences(_ files: [String], in text: String) throws {
        var missing = Set(files)
        if missing.isEmpty { return }
        guard missing.allSatisfy(ActionStorage.validAttachmentLeaf)
        else { throw failure("无效的附件路径。") }
        let fence = try NSRegularExpression(pattern: #"^\s*(`{3,}|~{3,})(.*)$"#)
        let tokens = try NSRegularExpression(pattern: #"(`+).*?\1|\\[\\\[\]*`]|\[\[[^\]\n]+\]\]|!?\[(?:\\.|[^\]\\\n])+\]\(([^\s)]+)\)"#)
        var marker: String?
        let prefix = "../Attachments/"
        for part in markdownLines(text) {
            let line = String(part)
            let source = line as NSString
            let range = NSRange(location: 0, length: source.length)
            if let match = fence.firstMatch(in: line, range: range) {
                let delimiter = source.substring(with: match.range(at: 1))
                if let active = marker {
                    if delimiter.hasPrefix(active), source.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { marker = nil }
                } else { marker = delimiter }
                continue
            }
            guard marker == nil, line.contains(prefix) else { continue }
            for match in tokens.matches(in: line, range: range) where match.range(at: 2).location != NSNotFound {
                let link = source.substring(with: match.range(at: 2))
                if link.hasPrefix(prefix) { missing.remove(String(link.dropFirst(prefix.count))) }
            }
        }
        guard missing.isEmpty else { throw failure("附件未在笔记中引用。") }
    }

    // Prepare complete, verified snapshots on the destination volume, outside
    // the workspace. Only the exclusive final Note link commits this batch.
    // After that point a lost response or interrupted publication is repairable
    // from the original private snapshots, without deleting any shared file.
    func commit(_ text: String, files: [String], verifying: Bool) throws {
        try checkReferences(files, in: text)
        let notes = storage.root.appendingPathComponent("Notes")
        if !verifying && mkdir(notes.path, 0o755) != 0 && errno != EEXIST { throw failure("无法创建笔记目录。") }
        let dir = open(notes.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW)
        guard dir >= 0 else { throw failure("笔记目录不可用。") }
        defer { close(dir) }
        let markdown = Data(text.utf8)
        var info = stat()
        if verifying {
            let fd = openat(dir, note, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
            guard fd >= 0 else { throw failure("找不到已提交的笔记。") }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            defer { try? handle.close() }
            guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size == markdown.count,
                  try handle.readToEnd() == markdown else { throw failure("笔记内容已改变。") }
        } else {
            guard fstatat(dir, note, &info, AT_SYMLINK_NOFOLLOW) != 0, errno == ENOENT
            else { throw failure("目标文件已存在。") }
        }

        // A matching external Note is not permission to publish a private
        // draft. Only repair a batch that reached the exclusive link step.
        let batch = Data((files.sorted().joined(separator: "\n") + "\n").utf8) + markdown
        let marker = ".commit-" + SHA256.hash(data: batch).map { String(format: "%02x", $0) }.joined()
        let owner = try directory(create: false, missingOK: true)
        defer { if owner >= 0 { close(owner) } }
        if verifying && (owner < 0 || fstatat(owner, marker, &info, AT_SYMLINK_NOFOLLOW) != 0 || info.st_mode & S_IFMT != S_IFREG) {
            for file in files { _ = try storage.attachmentForOpening(file) }
            return
        }

        let scratch = try storage.fm.url(for: .itemReplacementDirectory, in: .userDomainMask,
                                         appropriateFor: storage.root, create: true).resolvingSymlinksInPath()
        defer { try? storage.fm.removeItem(at: scratch) }
        guard scratch.path != storage.root.path, !scratch.path.hasPrefix(storage.root.path + "/"),
              chmod(scratch.path, 0o700) == 0 else { throw failure("无法准备本机笔记副本。") }
        let prepared = open(scratch.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW)
        guard prepared >= 0 else { throw failure("无法准备本机笔记副本。") }
        defer { close(prepared) }
        let shared = files.isEmpty ? -1 : try storage.attachmentDirectory(create: true)
        defer { if shared >= 0 { close(shared) } }
        var pending = [String]()
        for file in Set(files) {
            let bytes = verifying ? nil : try read(file)
            if fstatat(shared, file, &info, AT_SYMLINK_NOFOLLOW) == 0 {
                _ = try storage.verifiedAttachment(file, in: shared)
            } else {
                guard errno == ENOENT else { throw failure("无法核对附件副本。") }
                try storage.writeAttachment(bytes ?? read(file), file: file, in: prepared)
                pending.append(file)
            }
        }
        if !pending.isEmpty {
            var volume = stat()
            guard fstat(prepared, &volume) == 0, fstat(shared, &info) == 0, volume.st_dev == info.st_dev,
                  faccessat(shared, ".", W_OK | X_OK, 0) == 0 else { throw failure("附件目录不可写。") }
        }
        if !verifying {
            let url = scratch.appendingPathComponent(note)
            try markdown.write(to: url, options: .withoutOverwriting)
            guard try Data(contentsOf: url) == markdown else { throw failure("无法核对笔记副本。") }
            if !files.isEmpty {
                let fd = openat(owner, marker, O_CREAT | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600)
                guard fd >= 0 else { throw failure("无法保留附件提交记录。") }
                close(fd)
            }
            guard linkat(prepared, note, dir, note, 0) == 0 else {
                unlinkat(owner, marker, 0)
                throw failure("无法创建笔记。")
            }
        }
        for file in pending {
            guard linkat(prepared, file, shared, file, 0) == 0 || errno == EEXIST else { throw failure("无法发布附件。") }
        }
        for file in files { _ = try storage.verifiedAttachment(file, in: shared) }
        if verifying {
            // Later edits can already belong to this owner. Retire only the
            // interrupted submission, never an unrelated later snapshot.
            for file in files { unlinkat(owner, file, 0) }
            unlinkat(owner, marker, 0)
            _ = rmdir(ownerPath)
        } else {
            try? discard()
        }
    }

    private var ownerPath: String {
        storage.privateRoot.appendingPathComponent("PendingCaptures").appendingPathComponent(owner).path
    }

    func discard() throws {
        let fd = try directory(create: false, missingOK: true)
        guard fd >= 0 else { return }
        guard let entries = fdopendir(fd) else { close(fd); throw failure("无法读取本机草稿目录。") }
        defer { closedir(entries) }
        // Only unlink leaves of this opened directory. Never recursively remove
        // a replacement directory, follow a link, or touch a published copy.
        while let entry = readdir(entries) {
            let name = withUnsafeBytes(of: entry.pointee.d_name) { String(decoding: $0.prefix(Int(entry.pointee.d_namlen)), as: UTF8.self) }
            if name == "." || name == ".." { continue }
            guard unlinkat(fd, name, 0) == 0 else { throw failure("无法清理本机附件。") }
        }
        guard rmdir(ownerPath) == 0 || errno == ENOENT else { throw failure("无法清理本机草稿。") }
    }
}

// Match the reader's line boundaries. Swift treats CRLF as one Character.
// Keep the original indices so moves can copy each separator verbatim.
private func markdownLines(_ text: String) -> [Substring] {
    text.split(omittingEmptySubsequences: false) { $0 == "\r" || $0 == "\n" || $0 == "\r\n" }
}

// Rebase only the relative links emitted by the importer. Examples inside
// code and links that do not resolve to the workspace attachment directory
// must survive a move byte for byte, including their original line endings.
func rebasedAttachments(_ text: String, fromDepth depth: Int, toDepth target: Int) throws -> String {
    guard depth != target, text.contains("Attachments/") else { return text }
    let prefix = String(repeating: "../", count: depth) + "Attachments/"
    let replacement = String(repeating: "../", count: target) + "Attachments/"
    let fence = try NSRegularExpression(pattern: #"^\s*(`{3,}|~{3,})(.*)$"#)
    // Match inlineMarkdown in web/core.js, including escape tokens. Consuming
    // the escape as a token handles odd/even backslashes without lookbehind.
    // Code, wiki labels and other links consume their contents without edits.
    let token = try NSRegularExpression(pattern: #"(`+)([\s\S]*?)\1|!?\[((?:\\.|[^\]\\\n])+)\]\(([^\s)]+)\)|\*\*(.+?)\*\*|(?<!\\)\[\[([^\]\n]+)\]\]|\\([\\\[\]*`])|\*(?![\s*])(.+?)(?<![\s\\])\*"#)
    let destination = try NSRegularExpression(pattern: "^" + NSRegularExpression.escapedPattern(for: prefix) + #"[a-f0-9]{64}\.[a-z0-9]{2,5}$"#)
    func rebaseInline(_ line: String, in range: NSRange, level: Int, into edited: NSMutableString) {
        guard level <= 4 else { return }
        // Edit right to left so the original UTF-16 offsets remain valid.
        for match in token.matches(in: line, range: range).reversed() {
            let link = match.range(at: 4)
            if link.location != NSNotFound {
                if destination.firstMatch(in: line, range: link) != nil {
                    edited.replaceCharacters(in: NSRange(location: link.location, length: prefix.utf16.count), with: replacement)
                }
            } else {
                for group in [5, 8] where match.range(at: group).location != NSNotFound {
                    rebaseInline(line, in: match.range(at: group), level: level + 1, into: edited)
                }
            }
        }
    }
    var marker: String?
    func rebaseLine(_ line: String) -> String {
        let source = line as NSString
        let range = NSRange(location: 0, length: source.length)
        if let match = fence.firstMatch(in: line, range: range) {
            let delimiter = source.substring(with: match.range(at: 1))
            if let active = marker {
                if delimiter.hasPrefix(active), source.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { marker = nil }
            } else { marker = delimiter }
            return line
        }
        guard marker == nil, line.contains(prefix) else { return line }
        let edited = NSMutableString(string: line)
        rebaseInline(line, in: range, level: 0, into: edited)
        return edited as String
    }
    var result = ""
    for part in markdownLines(text) {
        result += rebaseLine(String(part))
        if part.endIndex != text.endIndex { result.append(text[part.endIndex]) }
    }
    return result
}

func moveNote(from source: URL, to target: URL, expected: String, fromDepth: Int, toDepth: Int) throws {
    let fm = FileManager.default
    guard !fm.fileExists(atPath: target.path) else { throw failure("目标文件已存在") }
    try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
    let text = try rebasedAttachments(expected, fromDepth: fromDepth, toDepth: toDepth)
    if text == expected {
        try fm.moveItem(at: source, to: target)
        return
    }
    let bytes = Data(text.utf8)
    try bytes.write(to: target, options: .withoutOverwriting)
    do {
        guard try Data(contentsOf: target) == bytes, try Data(contentsOf: source) == Data(expected.utf8)
        else { throw failure("CONFLICT: 文件已被外部修改") }
        try fm.removeItem(at: source)
    } catch {
        if (try? Data(contentsOf: target)) == bytes { try? fm.removeItem(at: target) }
        throw error
    }
}
