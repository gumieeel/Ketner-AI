import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { TrialTab } from '@/components/billing-trial';
import { CloseIcon } from '@/components/icons';
import { IconButton } from '@/components/ui/icon-button';
import { useAuth } from '@/features/auth/auth-store';
import { useTour } from '@/features/tour/store';
import { useWorkspace } from '@/features/workspace/store';
import { useTranslation, type TranslationKey } from '@/i18n';
import { cn } from '@/lib/cn';
import { useFocusTrap } from '@/lib/use-focus-trap';
import { Brand } from './brand';
import { LanguageToggle } from './language-toggle';
import { ThemeToggle } from './theme-toggle';

/** Обзор нужен один раз: его код грузится, только когда его открыли. */
const Tour = lazy(() => import('./tour'));

interface Section {
  to: string;
  label: TranslationKey;
  /** Раздел виден, только когда открыт аккаунту. */
  when?: 'skills' | 'scenarios';
}

/** Каждый день: что ждёт, с кем говорим, сколько заработали. */
const DAILY: readonly Section[] = [
  { to: '/today', label: 'today.title' },
  { to: '/inbox', label: 'nav.inbox' },
  { to: '/sales', label: 'sales.title', when: 'skills' },
  { to: '/money', label: 'money.title', when: 'skills' },
  { to: '/customers', label: 'customers.title', when: 'skills' },
  { to: '/stock', label: 'stock.title', when: 'skills' },
  { to: '/staff', label: 'staff.title', when: 'skills' },
  { to: '/documents', label: 'documents.title', when: 'skills' },
];
/** Как всё устроено: сами агенты и то, откуда они взялись. */
const SETUP: readonly Section[] = [
  { to: '/solutions', label: 'nav.solutions' },
  { to: '/scenarios', label: 'scenarios.link.title', when: 'scenarios' },
  { to: '/analyses', label: 'nav.analyses' },
  { to: '/requests', label: 'workspace.requests' },
];
const ACCOUNT: readonly Section[] = [
  { to: '/settings', label: 'nav.settings' },
  { to: '/pricing', label: 'nav.pricing' },
];
/** Внизу на телефоне — не больше четырёх разделов и «Ещё». */
const TABS = 4;

/** Адреса кабинета: после входа у них своё меню, без шапки и подвала сайта. */
const WORKSPACE_PATH =
  /^\/(today|inbox|sales|customers|money|stock|staff|documents|solutions|scenarios|analyses|requests)(\/|$)/;
export const isWorkspacePath = (pathname: string): boolean => WORKSPACE_PATH.test(pathname);

/**
 * Каркас кабинета (после входа). На компьютере слева — зелёный стол с закладками разделов: открытая
 * закладка того же цвета, что страница. На телефоне — четыре раздела внизу и «Ещё».
 */
export function WorkspaceShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const user = useAuth((state) => state.user);
  const open = useWorkspace();
  const { loadSections, loadWaiting } = open;
  const [moreAt, setMoreAt] = useState<string | null>(null);
  const touring = useTour((state) => state.open);
  const userId = user?.id ?? null;

  useEffect(() => {
    if (userId) loadSections(userId);
  }, [userId, loadSections]);
  useEffect(() => {
    if (userId) loadWaiting();
  }, [userId, pathname, loadWaiting]);

  const shown = (sections: readonly Section[]) =>
    sections.filter(({ when }) => !when || open[when]);
  const daily = shown(DAILY);
  const setup = shown(SETUP);
  const tabs = [...daily, ...setup].slice(0, TABS);
  const rest = [...daily, ...setup].slice(TABS);
  const admin: readonly Section[] = user?.isAdmin
    ? [{ to: '/admin', label: 'nav.adminPanel' }]
    : [];
  const account = [...ACCOUNT, ...admin];
  // «Ещё» закрывается само при переходе: открыто оно только на том адресе, где его открыли.
  const more = moreAt === pathname;
  const inRest = [...rest, ...account].some(({ to }) => pathname.startsWith(to));
  const count = (to: string) => (to === '/inbox' && open.waiting ? open.waiting : null);

  return (
    <div className="min-h-dvh bg-canvas text-text [--page-pad:1rem] sm:[--page-pad:2rem] lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-md focus:bg-action focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-accent-text focus:outline-none"
      >
        {t('nav.skipToContent')}
      </a>

      <aside className="on-desk hidden bg-desk lg:sticky lg:top-0 lg:flex lg:h-dvh lg:flex-col lg:overflow-y-auto">
        <div className="px-5 pt-5 pb-6">
          <Brand to="/today" />
        </div>
        <nav aria-label={t('nav.mainNavigation')} className="flex flex-col pl-2.5">
          {daily.map((section) => (
            <SideLink key={section.to} section={section} count={count(section.to)} />
          ))}
          <div className="my-3 mr-5 ml-2.5 h-px bg-stroke" aria-hidden="true" />
          {setup.map((section) => (
            <SideLink key={section.to} section={section} />
          ))}
        </nav>
        <nav aria-label={t('home.footerAccount')} className="mt-auto flex flex-col pt-6 pl-2.5">
          <TrialTab className="mr-5 mb-3 ml-2.5 text-[14px] leading-5 text-white underline decoration-stroke underline-offset-4 hover:decoration-white" />
          {account.map((section) => (
            <SideLink key={section.to} section={section} />
          ))}
          <TourButton className="min-h-10 rounded-l-md pr-4 pl-2.5 text-left text-[15px] text-white hover:bg-desk-2" />
        </nav>
        <div className="flex items-center justify-between px-3 pt-2 pb-4">
          <LanguageToggle />
          <ThemeToggle />
        </div>
      </aside>

      <div className="flex min-w-0 flex-col">
        <header className="on-desk flex h-14 items-center justify-between bg-desk px-4 lg:hidden">
          <Brand to="/today" />
          {user?.name ? (
            <span className="max-w-[45vw] truncate text-[14px] text-muted">{user.name}</span>
          ) : null}
        </header>
        <main
          id="main-content"
          tabIndex={-1}
          className="flex-1 pb-[calc(4.5rem+env(safe-area-inset-bottom))] outline-none lg:pb-0"
        >
          {children}
        </main>
      </div>

      <nav
        aria-label={t('workspace.tabs')}
        className="fixed inset-x-0 bottom-0 z-[var(--z-header)] flex border-t-2 border-text bg-canvas pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        {tabs.map(({ to, label }) => (
          <NavLink
            key={to}
            to={to}
            data-tour={to}
            className={({ isActive }) =>
              cn(
                'relative -mt-0.5 flex h-14 min-w-0 flex-auto items-center justify-center border-t-4 px-1 text-[14px] font-medium sm:flex-1',
                isActive && !more ? 'border-accent text-accent' : 'border-transparent text-text',
              )
            }
          >
            <span className="truncate">{t(tabLabel(to, label))}</span>
            {count(to) ? (
              <Count
                value={count(to)!}
                className="absolute top-1 right-1 h-4 min-w-4 bg-desk text-[12px] text-white"
              />
            ) : null}
          </NavLink>
        ))}
        <button
          type="button"
          aria-expanded={more}
          aria-haspopup="dialog"
          data-tour="more"
          onClick={() => setMoreAt(more ? null : pathname)}
          className={cn(
            '-mt-0.5 flex h-14 flex-auto items-center justify-center border-t-4 px-1 text-[14px] font-medium sm:flex-1',
            more || inRest ? 'border-accent text-accent' : 'border-transparent text-text',
          )}
        >
          {t('workspace.more')}
        </button>
      </nav>
      {more ? (
        <MoreSheet sections={rest} account={account} onClose={() => setMoreAt(null)} />
      ) : null}
      {touring && user ? (
        <Suspense fallback={null}>
          <Tour />
        </Suspense>
      ) : null}
    </div>
  );
}

/** «Мои автоматизации» внизу не помещаются: там короткое имя. */
const tabLabel = (to: string, label: TranslationKey): TranslationKey =>
  to === '/solutions' ? 'workspace.agents' : label;

/** Сколько ждёт. Цвет задаёт место: на столе — белая бирка, на бумаге — зелёная. */
function Count({ value, className }: { value: number; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-sm px-1 text-[13px] font-semibold tabular-nums',
        className,
      )}
    >
      {value > 99 ? '99+' : value}
    </span>
  );
}

function SideLink({ section: { to, label }, count }: { section: Section; count?: number | null }) {
  const { t } = useTranslation();
  return (
    <NavLink
      to={to}
      data-tour={to}
      className={({ isActive }) =>
        cn(
          'flex min-h-10 items-center justify-between gap-2 rounded-l-md pr-4 pl-2.5 text-[15px]',
          isActive
            ? 'bg-[var(--canvas)] font-semibold text-[var(--ink)]'
            : 'text-white hover:bg-desk-2',
        )
      }
    >
      {({ isActive }) => (
        <>
          <span className="truncate">{t(label)}</span>
          {count ? (
            <Count
              value={count}
              className={isActive ? 'bg-desk text-white' : 'bg-white text-[#0d4b35]'}
            />
          ) : null}
        </>
      )}
    </NavLink>
  );
}

/** Обзор ещё раз: забыл, где что, или показываешь кабинет сотруднику. */
function TourButton({ className, onStart }: { className: string; onStart?: () => void }) {
  const { t } = useTranslation();
  const start = useTour((state) => state.start);
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        onStart?.();
        start();
      }}
    >
      {t('tour.replay')}
    </button>
  );
}

/** Остальные разделы на телефоне: лист на весь экран, крупные строки. */
function MoreSheet({
  sections,
  account,
  onClose,
}: {
  sections: readonly Section[];
  account: readonly Section[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [onClose]);

  const row = ({ to, label }: Section, large: boolean) => (
    <li key={to}>
      <NavLink
        to={to}
        className={({ isActive }) =>
          cn(
            'flex items-center',
            large
              ? 'min-h-14 font-display text-[28px] leading-none font-bold'
              : 'min-h-12 text-[16px]',
            isActive ? 'text-accent' : 'text-text',
          )
        }
      >
        {t(label)}
      </NavLink>
    </li>
  );
  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={t('workspace.more')}
      className="fixed inset-x-0 top-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-[var(--z-drawer)] flex flex-col overflow-y-auto bg-canvas px-4 pb-6 lg:hidden"
    >
      <div className="flex h-14 shrink-0 items-center justify-end">
        <IconButton label={t('nav.closeMenu')} onClick={onClose}>
          <CloseIcon className="size-5" />
        </IconButton>
      </div>
      <ul className="ruled flex flex-col">{sections.map((section) => row(section, true))}</ul>
      <ul className="mt-6 flex flex-col border-t-2 border-text pt-2">
        {account.map((section) => row(section, false))}
        <li>
          <TourButton
            onStart={onClose}
            className="flex min-h-12 w-full items-center text-left text-[16px] text-text"
          />
        </li>
      </ul>
      <div className="mt-auto flex items-center justify-between pt-6">
        <LanguageToggle />
        <ThemeToggle />
      </div>
    </div>
  );
}
