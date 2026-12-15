let sequence = 0;
const pending = new Map();
window.nativeReply = (id, result) => {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  clearTimeout(request.timer);
  result.error ? request.reject(Object.assign(Error(result.error), {code: result.code})) : request.resolve(result);
};
export function native(cmd, args = {}, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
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
