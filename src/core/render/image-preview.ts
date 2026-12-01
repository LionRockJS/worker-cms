// The target stays in the fragment, outside CMS logs and request headers.
// Only the sandboxed image document can load an arbitrary HTTPS image.
export function imagePreviewDocument(nonce: string): Response {
  return new Response(`<!doctype html><meta charset="utf-8">
<style nonce="${nonce}">html,body,img{width:100%;height:100%;margin:0;display:block}img{object-fit:contain}img.cover{object-fit:cover}</style>
<img alt=""><script nonce="${nonce}">
const params = new URLSearchParams(location.hash.slice(1));
const image = document.querySelector('img');
const src = params.get('src');
const url = src && URL.canParse(src) ? new URL(src) : null;
if (url && url.protocol === 'https:' && !url.username && !url.password) {
  image.className = params.get('fit') === 'cover' ? 'cover' : '';
  function notify() {
    parent.postMessage({type:'cms-image-preview',width:image.naturalWidth,height:image.naturalHeight}, '*');
  }
  image.onload = image.onerror = notify;
  image.referrerPolicy = 'no-referrer';
  image.src = url.href;
}
</script>`, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; img-src https:; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts`,
    'X-Frame-Options': 'SAMEORIGIN',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  } });
}
