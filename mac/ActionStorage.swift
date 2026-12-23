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
    private func reviewedHead(_ expected: String, in directory: URL, workspace: String) throws -> Bool {
        let id = directory.lastPathComponent
        let current = try file("actions/\(id).json")
        guard let action = try JSONSerialization.jsonObject(with: Data(contentsOf: current)) as? [String: Any],
              action["revision"] as? String == expected else { return false }
        var records = [String: NSDictionary](), parents = [String: [String]](), children = [String: Int]()
        for url in try recordFiles(in: directory) {
            guard let record = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any],
                  record["workspaceId"] as? String == workspace, record["entityType"] as? String == "action",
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
        guard records[expected]?.isEqual(to: action) == true else { return false }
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
    private func write(_ path: String, _ text: String, workspace: String, expected: String?) throws -> Bool {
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
                if let expected, (try? reviewedHead(expected, in: directory, workspace: workspace)) != true { return false }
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
        case "attachmentImport":
            guard let encoded = req["base64"] as? String, encoded.utf8.count <= ((Self.maxBytes + 2) / 3) * 4,
                  let bytes = Data(base64Encoded: encoded) else { throw failure("附件数据无效或超过 32 MB。") }
            return ["file": try publishAttachment(name: req["name"] as? String ?? "", bytes: bytes)]
        case "attachmentRead":
            return try readAttachmentImage(req["file"] as? String ?? "")
        case "actionFiles": let records = try files(req["known"] as? [String: String] ?? [:]); return ["files": records, "warnings": readWarnings, "stamps": stamps]
        case "actionWrite":
            let written = try write(req["path"] as? String ?? "", req["text"] as? String ?? "",
                                    workspace: id, expected: req["expectedRevision"] as? String)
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

    private func attachmentDirectory(create: Bool) throws -> Int32 {
        if create && mkdir(attachments.path, 0o755) != 0 && errno != EEXIST { throw failure("无法创建附件目录。") }
        let fd = open(attachments.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { throw failure("附件目录不可用。") }
        return fd
    }

    func verifiedAttachment(_ file: String, in directory: Int32) throws -> Data {
        guard file.range(of: #"\A[a-f0-9]{64}\.[a-z0-9]{2,5}\z"#, options: .regularExpression) != nil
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
        guard linkat(dir, temporary, dir, file, 0) == 0 || errno == EEXIST,
              try verifiedAttachment(file, in: dir) == bytes else { throw failure("无法核对附件副本。") }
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

// Rebase only the relative links emitted by the importer. Examples inside
// code and links that do not resolve to the workspace attachment directory
// must survive a move byte for byte, including their original line endings.
func rebasedAttachments(_ text: String, fromDepth depth: Int, toDepth target: Int) throws -> String {
    guard depth != target, text.contains("Attachments/") else { return text }
    let prefix = String(repeating: "../", count: depth) + "Attachments/"
    let replacement = String(repeating: "../", count: target) + "Attachments/"
    let fence = try NSRegularExpression(pattern: #"^\s*(`{3,}|~{3,})(.*)$"#)
    let token = try NSRegularExpression(pattern: #"(`+).*?\1|!?\[[^\]\n]+\]\(("# + NSRegularExpression.escapedPattern(for: prefix) + #")[a-f0-9]{64}\.[a-z0-9]{2,5}\)"#)
    var marker: String?
    return text.components(separatedBy: "\n").map { line in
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
        for match in token.matches(in: line, range: range).reversed() where match.range(at: 2).location != NSNotFound {
            edited.replaceCharacters(in: match.range(at: 2), with: replacement)
        }
        return edited as String
    }.joined(separator: "\n")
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
