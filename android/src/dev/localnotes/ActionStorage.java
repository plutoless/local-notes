package dev.localnotes;

import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.util.AtomicFile;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

// Synchronized JSON and immutable revisions are the authoritative action storage.
final class ActionStorage {
    private final MainActivity activity;
    private JSONArray readWarnings = new JSONArray();
    private JSONObject known = new JSONObject(), stamps = new JSONObject();
    private final Uri tree;
    private final File root;
    ActionStorage(MainActivity activity) {
        this(activity, activity.tree);
    }
    ActionStorage(MainActivity activity, Uri tree) {
        this.activity = activity;
        this.tree = tree;
        this.root = new File(activity.getFilesDir(), "Sample/LocalNotesData");
    }
    private Uri resolve(String path, boolean create) throws Exception {
        Uri cursor = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
        String[] parts = ("LocalNotesData/" + path).split("/");
        for (int i = 0; i < parts.length; i++) {
            Uri next = activity.child(cursor, parts[i]);
            if (next == null && create) next = DocumentsContract.createDocument(activity.getContentResolver(), cursor,
                i == parts.length - 1 && parts[i].endsWith(".json") ? "application/json" : DocumentsContract.Document.MIME_TYPE_DIR, parts[i]);
            if (next == null) throw new FileNotFoundException(path);
            cursor = next;
        }
        return cursor;
    }
    private String read(String path) throws Exception {
        try (InputStream in = tree == null ? new FileInputStream(new File(root, path)) : activity.getContentResolver().openInputStream(resolve(path, false))) {
            if (in == null) throw new IOException("Action record unavailable");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192]; int size;
            while ((size = in.read(buffer)) != -1) { out.write(buffer, 0, size); if (out.size() > 2000000) throw new IOException("Action record exceeds 2 MB"); }
            return out.toString("UTF-8");
        }
    }
    private boolean write(String path, String text, boolean immutable, JSONObject request) throws Exception {
        if (immutable) {
            try { if (!read(path).equals(text)) throw new IOException("Immutable revision already exists"); return true; }
            catch (FileNotFoundException missing) {
                if (request != null && request.has("expectedRevision") &&
                    !reviewedHead(path.split("/")[1], request.getString("expectedRevision"), request.getString("workspaceId"))) return false;
            }
        }
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        if (tree == null) {
            File file = new File(root, path);
            if (!file.getParentFile().isDirectory() && !file.getParentFile().mkdirs()) throw new IOException("Cannot create action directory");
            if (immutable) {
                if (!file.createNewFile()) throw new IOException("Revision already exists");
                try (FileOutputStream out = new FileOutputStream(file)) { out.write(bytes); out.getFD().sync(); }
            } else {
                AtomicFile atomic = new AtomicFile(file); FileOutputStream out = atomic.startWrite();
                try { out.write(bytes); atomic.finishWrite(out); } catch (Exception e) { atomic.failWrite(out); throw e; }
            }
        } else {
            Uri uri = resolve(path, true);
            try (OutputStream out = activity.getContentResolver().openOutputStream(uri, "wt")) {
                if (out == null) throw new IOException("Cannot write action record"); out.write(bytes);
            }
        }
        if (!read(path).equals(text)) throw new IOException("Action write verification failed; retain the edit and retry");
        return true;
    }
    String workspace() throws Exception {
        String text;
        try { text = read("workspace.json"); }
        catch (FileNotFoundException missing) {
            text = new JSONObject().put("formatVersion", 1).put("workspaceId", UUID.randomUUID().toString()).toString();
            write("workspace.json", text, true, null);
        }
        JSONObject record = new JSONObject(text);
        if (record.getInt("formatVersion") != 1) throw new IOException("Unsupported workspace format");
        String id = record.getString("workspaceId"); UUID.fromString(id); return id;
    }
    private void readRecord(String path, JSONObject files) {
        try { files.put(path, read(path)); }
        catch (Exception error) { try { readWarnings.put(new JSONObject().put("path", path).put("message", error.getMessage())); } catch (JSONException ignored) { /* String fields are JSON-safe. */ } }
    }
    private void listLocal(File directory, String prefix, JSONObject files) throws Exception {
        if (!directory.exists()) return;
        File[] children = directory.listFiles(); if (children == null) throw new IOException("Action directory unavailable");
        for (File file : children) {
            if (!file.getCanonicalPath().startsWith(root.getCanonicalPath() + "/")) throw new IOException("Action path escapes workspace");
            String path = prefix + file.getName();
            if (file.isDirectory()) listLocal(file, path + "/", files);
            else if (path.endsWith(".json")) {
                String stamp = file.lastModified() + ":" + file.length(); stamps.put(path, stamp);
                if (!stamp.equals(known.optString(path))) readRecord(path, files);
            }
        }
    }
    private void listTree(Uri directory, String prefix, JSONObject files, int depth) throws Exception {
        if (depth > 3) throw new IOException("Invalid action directory depth");
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(directory));
        try (Cursor cursor = activity.getContentResolver().query(children, new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_LAST_MODIFIED, DocumentsContract.Document.COLUMN_SIZE}, null, null, null)) {
            if (cursor == null) throw new IOException("Action directory unavailable");
            while (cursor.moveToNext()) {
                String path = prefix + cursor.getString(1);
                Uri uri = DocumentsContract.buildDocumentUriUsingTree(tree, cursor.getString(0));
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(cursor.getString(2))) listTree(uri, path + "/", files, depth + 1);
                else if (path.endsWith(".json")) {
                    String stamp = cursor.getString(3) + ":" + cursor.getString(4); stamps.put(path, stamp);
                    // Providers without timestamps cannot safely cache reads.
                    if (cursor.isNull(3) || cursor.getLong(3) == 0 || !stamp.equals(known.optString(path))) readRecord(path, files);
                }
            }
        }
    }
    // A peer can commit a revision before updating the current file or index.
    private List<String> currentCopies(String id) throws Exception {
        List<String> names = new ArrayList<>();
        if (tree == null) {
            String[] files = new File(root, "actions").list();
            if (files == null) throw new IOException("Action directory unavailable");
            Collections.addAll(names, files);
        } else {
            Uri directory = resolve("actions", false);
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(directory));
            try (Cursor cursor = activity.getContentResolver().query(children,
                    new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                if (cursor == null) throw new IOException("Action directory unavailable");
                while (cursor.moveToNext()) names.add(cursor.getString(0));
            }
        }
        names.removeIf(name -> !name.startsWith(id + ".") || !name.endsWith(".json") || name.equals(id + ".json"));
        return names;
    }

    private boolean reviewedHead(String id, String expected, String workspaceId) {
        try {
            JSONObject current = new JSONObject(read("actions/" + id + ".json"));
            if (!current.getString("revision").equals(expected)) return false;
            String directory = "revisions/" + id;
            JSONObject files = new JSONObject();
            known = new JSONObject();
            readWarnings = new JSONArray();
            if (tree == null) listLocal(new File(root, directory), directory + "/", files);
            else listTree(resolve(directory, false), directory + "/", files, 0);
            if (readWarnings.length() != 0) return false;
            Map<String, JSONObject> records = new HashMap<>();
            Map<String, Integer> children = new HashMap<>();
            for (Iterator<String> paths = files.keys(); paths.hasNext();) {
                JSONObject record = new JSONObject(files.getString(paths.next()));
                if (!workspaceId.equals(record.getString("workspaceId")) || !"action".equals(record.getString("entityType"))
                    || !id.equals(record.getString("entityId"))) return false;
                String revision = record.getString("revision");
                JSONObject prior = records.put(revision, record);
                if (prior != null) {
                    if (!prior.toString().equals(record.toString())) return false;
                    continue;
                }
                JSONArray ancestors = record.getJSONArray("parents");
                for (int i = 0; i < ancestors.length(); i++) children.merge(ancestors.getString(i), 1, Integer::sum);
            }
            if (!current.toString().equals(String.valueOf(records.get(expected)))) return false;
            for (String name : currentCopies(id)) {
                JSONObject copy = new JSONObject(read("actions/" + name));
                if (!copy.toString().equals(String.valueOf(records.get(copy.getString("revision"))))) return false;
            }
            // Removing the reviewed tip must consume all history, including merge parents.
            Deque<String> tips = new ArrayDeque<>();
            for (String revision : records.keySet()) if (!children.containsKey(revision)) tips.add(revision);
            if (tips.size() != 1 || !expected.equals(tips.peek())) return false;
            while (!tips.isEmpty()) {
                JSONObject record = records.remove(tips.pop());
                if (record == null) return false;
                JSONArray ancestors = record.getJSONArray("parents");
                for (int i = 0; i < ancestors.length(); i++) {
                    String parent = ancestors.getString(i);
                    if (children.merge(parent, -1, Integer::sum) == 0) tips.add(parent);
                }
            }
            return records.isEmpty();
        } catch (Exception unavailable) { return false; }
    }

    JSONObject run(JSONObject request) throws Exception {
        String workspaceId = workspace(), cmd = request.getString("cmd");
        if (cmd.equals("workspace")) return new JSONObject().put("workspaceId", workspaceId).put("root", tree == null ? "Sample" : DocumentsContract.getTreeDocumentId(tree));
        if (!workspaceId.equals(request.optString("workspaceId"))) throw new IOException("Workspace changed; reopen the action");
        switch (cmd) {
            case "actionFiles":
                JSONObject files = new JSONObject(); readWarnings = new JSONArray();
                known = request.optJSONObject("known"); if (known == null) known = new JSONObject(); stamps = new JSONObject();
                for (String name : new String[]{"actions", "initiatives", "topics", "candidates", "revisions"}) {
                    try { if (tree == null) listLocal(new File(root, name), name + "/", files);
                    else { try { listTree(resolve(name, false), name + "/", files, 0); } catch (FileNotFoundException missing) { /* An empty collection is valid. */ } }
                    } catch (Exception error) { readWarnings.put(new JSONObject().put("path", name + "/").put("message", error.getMessage())); }
                }
                return new JSONObject().put("files", files).put("warnings", readWarnings).put("stamps", stamps);
            case "actionWrite":
                String path = request.getString("path");
                if (!path.matches("((?:actions|initiatives|topics|candidates)/[a-fA-F0-9-]{36}|revisions/[a-fA-F0-9-]{36}/[a-fA-F0-9-]{36})\\.json")) throw new IOException("Invalid action record path");
                // Each request has its own ActionStorage. Share the lock across local writers.
                synchronized (ActionStorage.class) {
                    boolean written = write(path, request.getString("text"), path.startsWith("revisions/"), request);
                    return written ? new JSONObject() : new JSONObject().put("stale", true);
                }
            case "actionIndex": case "actionQuery":
                return new ActionIndex(activity.getFilesDir(), workspaceId, request.optString("entityType", "action")).run(request);
            default: throw new IOException("Unknown action storage command");
        }
    }
}
