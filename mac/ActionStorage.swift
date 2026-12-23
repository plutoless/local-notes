import Foundation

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
