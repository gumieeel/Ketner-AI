import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@/i18n';
import { Fold } from './fold';

interface Entry {
  id: string;
  title: string;
}

/**
 * Оглавление длинной страницы: собирает заголовки разделов (h2) внутри `root`. На широком экране —
 * список сбоку, на узком — одна раскрывающаяся строка. Разделы появляются и исчезают вместе с
 * ответами сервера, поэтому список следит за разметкой, а не задаётся вручную.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function usePageIndex(root: { current: HTMLElement | null }, enabled = true): Entry[] {
  const [entries, setEntries] = useState<Entry[]>([]);
  const seq = useRef(0);
  useEffect(() => {
    const element = root.current;
    if (!enabled || !element || typeof MutationObserver === 'undefined') return;
    const read = () => {
      const next = [...element.querySelectorAll('h2')]
        .filter((heading) => !heading.closest('[role="dialog"]'))
        .map((heading) => {
          // Номер сквозной, а не по месту: раздел, появившийся посередине, не займёт чужой адрес.
          if (!heading.id) heading.id = `section-${(seq.current += 1)}`;
          return { id: heading.id, title: heading.textContent?.trim() ?? '' };
        })
        .filter(({ title }) => title !== '');
      setEntries((current) =>
        current.length === next.length &&
        current.every(({ id, title }, at) => id === next[at]!.id && title === next[at]!.title)
          ? current
          : next,
      );
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(element, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [root, enabled]);
  return entries;
}

function Links({ entries }: { entries: readonly Entry[] }) {
  return (
    <ul className="flex flex-col">
      {entries.map(({ id, title }) => (
        <li key={id}>
          <a
            href={`#${id}`}
            className="flex min-h-9 items-center py-1 text-[15px] leading-5 text-accent underline underline-offset-4 max-lg:min-h-11"
          >
            {title}
          </a>
        </li>
      ))}
    </ul>
  );
}

export function PageIndex({ entries }: { entries: readonly Entry[] }) {
  const { t } = useTranslation();
  if (entries.length < 3) return null;
  return (
    <nav aria-label={t('pageIndex.title')}>
      <div className="panel sticky top-10 max-xl:hidden">
        <p className="mb-1 text-[15px] font-semibold text-text">{t('pageIndex.title')}</p>
        <Links entries={entries} />
      </div>
      <Fold title={t('pageIndex.title')} className="mt-8 xl:hidden">
        <Links entries={entries} />
      </Fold>
    </nav>
  );
}
