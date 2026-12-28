import { requestContext } from '../../http/request-context';
import { classLevel, type DataClass } from './model';

// Keep the strongest class across explicit audit flushes and the final drain.
export function includeClassification(value: DataClass | 'none'): void {
  const context = requestContext.getStore();
  if (context && value !== 'none' && classLevel(value) > classLevel(context.responseClass)) context.responseClass = value;
}

export function classificationLabel() {
  return requestContext.getStore()?.responseClass?.toUpperCase();
}

export function labelFile(headers: Headers, key: string): void {
  const label = classificationLabel();
  if (!label) return;
  headers.set('X-CMS-Classification', label);
  const name = encodeURIComponent(key.split('/').pop() || 'download').replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
  const mode = headers.get('Content-Disposition')?.startsWith('attachment') ? 'attachment' : 'inline';
  headers.set('Content-Disposition', `${mode}; filename*=UTF-8''${label}-${name}`);
}
