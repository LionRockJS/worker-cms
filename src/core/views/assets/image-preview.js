// Remote images load in an opaque-origin frame. The editor keeps the original
// image element so that saving rich text does not persist the frame URL.
(function () {
  if (window.WorkerCmsImages) return;
  const originals = new WeakMap();
  const frames = new WeakMap();

  function display(img, src, fit = 'contain') {
    if (!src) return img;
    let url;
    try { url = new URL(src, location.href); } catch { return img; }
    if (url.protocol !== 'https:' || url.origin === location.origin) {
      if (img.getAttribute('src') !== src) img.setAttribute('src', src);
      return img;
    }
    const frame = document.createElement('iframe');
    frame.className = img.className;
    frame.style.pointerEvents = 'none';
    frame.style.border = '0';
    frame.tabIndex = -1;
    frame.title = img.alt || 'Image preview';
    frame.referrerPolicy = 'no-referrer';
    frame.setAttribute('sandbox', 'allow-scripts');
    for (const attr of ['width', 'height', 'data-avatar-img']) {
      if (img.hasAttribute(attr)) frame.setAttribute(attr, img.getAttribute(attr));
    }
    frame.src = '/assets/image-preview#' + new URLSearchParams({ src: url.href, fit });
    const original = img.cloneNode(false);
    original.setAttribute('src', src);
    originals.set(frame, original);
    frame.dataset.cmsImageFrame = '';
    frame.addEventListener('load', () => { if (frame.contentWindow) frames.set(frame.contentWindow, frame); });
    return frame;
  }

  window.addEventListener('message', (event) => {
    if (event.origin !== 'null' || event.data?.type !== 'cms-image-preview') return;
    const frame = frames.get(event.source) || [...document.querySelectorAll('[data-cms-image-frame]')]
      .find((candidate) => originals.has(candidate) && candidate.contentWindow === event.source);
    if (!frame) return;
    const { width, height } = event.data;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      frame.dispatchEvent(new Event('error'));
      return;
    }
    if (frame.closest('[data-richtext-preview]')) {
      const original = originals.get(frame);
      if (!original.hasAttribute('width')) frame.width = String(width);
      if (!original.hasAttribute('height')) frame.height = String(height);
      frame.style.maxWidth = '100%';
      frame.style.aspectRatio = width + ' / ' + height;
      if (!original.hasAttribute('height')) frame.style.height = 'auto';
    }
  });

  function scan(root) {
    root.querySelectorAll('img[src]').forEach((img) => {
      if (img.hasAttribute('data-picture-preview')) return;
      const frame = display(img, img.getAttribute('src'), img.classList.contains('object-cover') ? 'cover' : 'contain');
      if (frame !== img) img.replaceWith(frame);
    });
  }

  function authoredHtml(root) {
    const copy = root.cloneNode(true);
    const live = root.querySelectorAll('[data-cms-image-frame]');
    copy.querySelectorAll('[data-cms-image-frame]').forEach((frame, i) => {
      const original = originals.get(live[i]);
      if (original) frame.replaceWith(original.cloneNode(false));
    });
    return copy.innerHTML;
  }
  window.WorkerCmsImages = { display, scan, authoredHtml };
})();
