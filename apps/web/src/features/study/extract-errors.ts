import type { TranslationKey } from '@/i18n';
import type { ExtractFailure } from './extract';

/** Почему файл не прочитался — словами сайта; параметры `max` и `pages`. */
export const EXTRACT_ERRORS: Record<ExtractFailure, TranslationKey> = {
  unsupported: 'study.materials.error.unsupported',
  file_too_big: 'study.materials.error.fileTooBig',
  unreadable: 'study.materials.error.unreadable',
  encrypted: 'study.materials.error.encrypted',
  too_many_pages: 'study.materials.error.tooManyPages',
  no_text: 'study.materials.error.noText',
};
