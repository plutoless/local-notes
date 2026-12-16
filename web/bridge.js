let sequence = 0;
const pending = new Map();

// A host can deliver a timed-out write reply to a reloaded document in the same WebView.
// Keep its IDs separate from ordinary requests and never reuse one in this page session.
function nextReceiptId() {
  const key = 'localnotes:last-storage-receipt-id';
  const id = Number(window.sessionStorage.getItem(key)) - 1;
  if (!Number.isInteger(id) || id >= 0 || id < -0x80000000) throw Error('Storage receipt ID unavailable');
  window.sessionStorage.setItem(key, String(id));
  return id;
}
window.nativeReply = (id, result) => {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  clearTimeout(request.timer);
  result.error ? request.reject(Object.assign(Error(result.error), {code: result.code})) : request.resolve(result);
};
export function native(cmd, args = {}, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = timeoutMs ? nextReceiptId() : ++sequence;
    if (id > 0x7fffffff) throw Error('Request ID range exhausted; reload the app');
    const timer = timeoutMs && setTimeout(() => {
      pending.delete(id);
      reject(Error('Storage acknowledgement timed out'));
    }, timeoutMs);
    pending.set(id, {resolve, reject, timer});
    const message = JSON.stringify({id, cmd, ...args});
    try {
      if (window.webkit?.messageHandlers?.notes) window.webkit.messageHandlers.notes.postMessage(message);
      else if (window.NotesNative) window.NotesNative.request(message);
      else throw Error('Please open the local app.');
    } catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
  });
}
