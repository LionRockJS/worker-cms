import { adminLayout } from '../../render/admin-layout';
import type { BaseTemplateProps } from '../../render/layout-types';
import { renderView } from '../../render/client-view';
import type { Page, PageVersion, Tag, Taxonomy } from '../../../types';
import { getLectScalar } from '../../pages/lect/fields';
import type { PagePublicationStatus } from '../../../contracts/publish';
import type { UiTranslator } from '../../i18n';
import type { EditorScript } from '../../extensions';
import { renderStructuredEditor, type StructuredEditorInput } from '../structured-content/model';
import { editorTags } from './tags';
import { editorVersions } from './versions';

function editorChips(editors: string | null | undefined): string[] {
  return (editors ?? '')
    .split(',')
    .map((editor) => editor.trim())
    .filter(Boolean);
}

export async function editorPage(views: Fetcher, opts: BaseTemplateProps & {
  page?: Page;
  creatorName?: string;
  pageAccessHref?: string;
  canPublishPage?: boolean;
  canDeletePage?: boolean;
  showLegacyEditors?: boolean;
  modifierName?: string;
  /** Resolved display names for the page's `editors` ids (for the editors
   *  combobox chips); unresolved ids fall back to the raw id. */
  editorUsers?: Array<{ id: number; name: string }>;
  version?: PageVersion;
  isVersionPreview?: boolean;
  liveVersionId?: number;
  isPublished?: boolean;
  publicationStatus?: PagePublicationStatus;
  isLiveSynced?: boolean;
  /** An active record hold on the page (it cannot be purged), and the Holds screen for those who may change it. */
  hold?: { reason: string; keepUntil: string; plugin: string } | null;
  holdHref?: string;
  parentPages: Page[];
  tags: Tag[];
  taxonomies: Taxonomy[];
  selectedTagIds: number[];
  errors?: string[];
  flash?: string;
  action: string;
  defaultPageType?: string;
  /** Timezone pre-filled into the start/end window when the page has none. */
  defaultTimezone?: string;
  /** Where the back arrow / Cancel button return to (e.g. a plugin dashboard). Defaults to /admin. */
  backHref?: string;
  /** Current draft's lect JSON — when previewing a version, the raw-metadata
   *  panel diffs the version against this instead of showing the editable box. */
  draftLect?: string;
  /** The stored lect, sealed values as ciphertext, for a viewer with
   *  `content:raw`. Leave it out and the raw-metadata textarea is not shown. */
  rawLect?: string;
  /** Server-side UI translation for the document title. */
  t?: UiTranslator;
  structured?: StructuredEditorInput;
  editorScripts?: EditorScript[];
}): Promise<string> {
  const {
    userAvatar,
    currentUserId,
    page,
    creatorName,
    modifierName,
    version,
    isVersionPreview = false,
    liveVersionId,
    isPublished = false,
    isLiveSynced = false,
    parentPages,
    tags,
    taxonomies,
    selectedTagIds,
    errors = [],
    flash,
    action,
    defaultPageType = '',
    defaultTimezone = '',
    backHref = '/admin',
    structured,
  } = opts;

  const isEdit = !!page;
  const publicationStatus = opts.publicationStatus ?? 'draft';
  const translate = opts.t ?? ((_key: string, fallback: string) => fallback);
  const pageTitle = isEdit
    ? `${translate('view_strings.sections_editor.edit_prefix', 'Edit: ')}${page.name}`
    : translate('view_strings.sections_editor.new_page', 'New Page');
  const pageType = (structured ? getLectScalar(structured.lect, '_type') : '') || page?.page_type || defaultPageType || 'default';
  const structuredModel = structured ? renderStructuredEditor(structured) : null;
  const pageEditorChips = opts.editorUsers
    ?? editorChips(page?.editors).map((id) => ({ id, name: `#${id}` }));
  const parentOptions = parentPages
    .filter((parent) => parent.id !== page?.id)
    .map((parent) => ({
      id: parent.id,
      name: parent.name,
      slug: parent.slug,
      label: `/${parent.slug}`,
      selected: page?.page_id === parent.id || parentPages.length === 1,
    }));
  const selectedParent = parentOptions.find((parent) => parent.selected);
  const versionModel = editorVersions({
    versions: structured?.versions,
    previewVersion: isVersionPreview ? version : undefined,
    liveVersionId,
    href: page ? `/admin/pages/${page.id}/edit` : action,
    timezone: defaultTimezone,
    draftLect: opts.draftLect,
    previewLect: page?.lect ?? '',
  });

  const body = await renderView(views, '/templates/editor.json', {
    publishEnabled: opts.publishEnabled !== false,
    pageTitle,
    pageAccessHref: opts.pageAccessHref,
    canPublishPage: opts.canPublishPage !== false,
    canDeletePage: opts.canDeletePage !== false,
    showLegacyEditors: !!opts.showLegacyEditors,
    action,
    backHref,
    deleteAction: page ? `/admin/pages/${page.id}/delete` : '',
    unpublishAction: page ? `/admin/pages/${page.id}/unpublish?return_to=${encodeURIComponent(`/admin/pages/${page.id}/edit`)}` : '',
    readHref: page ? `/admin/pages/${page.id}/read` : '',
    isEdit,
    isPublished,
    isLiveSynced,
    isVersionPreview: versionModel.isVersionPreview,
    selectedVersion: versionModel.selectedVersion,
    publicationStatus,
    errors,
    hasErrors: errors.length > 0,
    flash,
    hasFlash: !!flash,
    hold: opts.hold ?? null,
    holdHref: opts.holdHref ?? '',
    page: {
      id: page?.id ?? '',
      name: page?.name ?? '',
      slug: page?.slug ?? '',
      pageType: page?.page_type ?? defaultPageType,
      weight: page?.weight ?? 5,
      start: page?.start ?? '',
      end: page?.end ?? '',
      timezone: page?.timezone ?? defaultTimezone,
      creator: page?.creator ?? '',
      creatorName: creatorName ?? '',
      hasCreator: !!creatorName,
      editors: page?.editors ?? '',
      editorChips: pageEditorChips,
      hasEditorChips: pageEditorChips.length > 0,
      modifierName: modifierName ?? '',
      hasModifier: !!modifierName,
      lect: page?.lect ?? '',
    },
    lectDiffHtml: versionModel.lectDiffHtml,
    hasLectDiff: versionModel.hasLectDiff,
    showRawLect: opts.rawLect !== undefined,
    rawLect: opts.rawLect ?? '',
    parentOptions,
    selectedParent: {
      id: selectedParent?.id ?? '',
      label: selectedParent?.label ?? '',
    },
    pageTypeOptions: structured
      ? Object.keys(structured.config.blueprint).map((pageType) => ({ value: pageType }))
      : [],
    structuredBlock: '',
    structuredModel,
    ...editorTags(tags, taxonomies, selectedTagIds, structured?.config, pageType),
    versions: versionModel.versions,
    hasVersions: versionModel.hasVersions,
    currentUserId,
    userAvatar,
  });

  return adminLayout(views, opts, { title: pageTitle, body, editorSync: isEdit, editorScripts: opts.editorScripts });
}
