import {attachmentPrefix, attachmentFile} from './core.js';

export function attachmentFiles(event) {
  return Array.from((event.clipboardData ?? event.dataTransfer)?.files ?? []);
}

export function readAttachment(file) {
  return new Promise((resolve, reject) => {
    if (!file.size || file.size > 32 * 1024 * 1024) return reject(Error('附件为空或超过 32 MB。'));
    const reader = new FileReader();
    reader.onload = () => {
      const name = file.name || (file.type === 'image/png' ? '截图.png' : '');
      resolve({name, base64:reader.result.slice(reader.result.indexOf(',') + 1)});
    };
    reader.onerror = reader.onabort = () => reject(Error('无法读取附件。'));
    reader.readAsDataURL(file);
  });
}

export function attachmentMarkdown(notePath, {name, file}) {
  const link = attachmentPrefix(notePath) + file;
  if (attachmentFile(notePath, link) !== file) throw Error('附件路径无效。');
  const label = name.replace(/[\x00-\x1f\x7f\[\]\\|`]/g, '_').trim() || '附件';
  return (/\.(png|jpe?g|gif|webp|heic|tiff?|bmp|avif)$/.test(file) ? '!' : '') + '[' + label + '](' + link + ')';
}

// Start reading in the paste/drop turn. A copy failure keeps the captured
// bytes available for retry, even if the external file has since gone away.
export function bindNoteAttachments(body, {context, request, status, notice}) {
  let composing = false, revision = 0, pending, retry;
  body.addEventListener('compositionstart', () => { composing = true; revision++; });
  body.addEventListener('compositionend', () => { composing = false; });
  body.addEventListener('input', () => revision++);
  body.addEventListener('dragover', event => {
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }
  });
  function insert(payload, owner) {
    const {selectionStart:start, selectionEnd:end, value} = body;
    const version = revision;
    const owns = () => context()?.key === owner.key;
    const unchanged = () => owns() && !composing && !body.hidden && revision === version &&
      body.value === value && body.selectionStart === start && body.selectionEnd === end;
    status('正在复制附件…');
    retry = null;
    pending = (async () => {
      let files;
      try {
        files = await payload;
        const links = [];
        for (const file of files) {
          if (!unchanged()) throw Error('插入位置已改变。');
          const {file:leaf} = await request('attachmentImport', {workspaceId:owner.workspaceId, ...file});
          links.push(attachmentMarkdown(owner.path, {name:file.name, file:leaf}));
        }
        if (!unchanged()) throw Error('插入位置已改变。');
        body.setRangeText(links.join('\n'), start, end, 'end');
        body.dispatchEvent(new Event('input', {bubbles:true}));
        status('');
      } catch (error) {
        if (!owns()) return;
        if (files) retry = () => {
          if (!owns() || composing || body.hidden || pending) return;
          body.focus();
          insert(files, owner);
        };
        status('附件未插入。' + error.message, Boolean(retry));
      } finally {
        pending = null;
      }
    })();
  }
  function receive(event) {
    const files = attachmentFiles(event);
    if (!files.length) return;
    event.preventDefault();
    const owner = context();
    if (!owner || body.hidden || composing || pending) {
      notice('请先完成当前输入或附件复制，再重新插入。');
      return;
    }
    insert(Promise.all(files.map(readAttachment)), owner);
  }
  body.addEventListener('paste', receive);
  body.addEventListener('drop', receive);
  return {
    pending: () => pending,
    retry: () => retry?.(),
    reset() { retry = null; composing = false; revision++; status(''); }
  };
}

// Only hydrate buttons produced by the escaped Markdown renderer. Bytes stay
// on the existing workspace-scoped bridge, outside the app asset URL scheme.
export function loadAttachmentImages(container, request) {
  let active = true;
  for (const button of container.querySelectorAll('[data-attachment][data-image]')) {
    const label = button.getAttribute('aria-label').slice('打开附件：'.length);
    const unavailable = () => { if (active) button.textContent = label + '（图片不可用）'; };
    request('attachmentRead', button.dataset.attachment).then(({mime, base64}) => {
      if (!active) return;
      const image = new Image();
      image.alt = label;
      image.onerror = unavailable;
      image.src = 'data:' + mime + ';base64,' + base64;
      button.replaceChildren(image);
    }).catch(unavailable);
  }
  return () => { active = false; };
}
