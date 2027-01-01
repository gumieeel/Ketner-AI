import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { CloseIcon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { buttonClasses } from '@/components/ui/button-classes';
import { IconButton } from '@/components/ui/icon-button';
import { useAuth } from '@/features/auth/auth-store';
import { useTour } from '@/features/tour/store';
import { tourSteps } from '@/features/tour/steps';
import { useWorkspace } from '@/features/workspace/store';
import { useTranslation } from '@/i18n';
import { useFocusTrap } from '@/lib/use-focus-trap';
import { BOT_URL } from '@/pages/telegram-app/shared';

/** С этой ширины меню слева; уже — разделы внизу (breakpoint lg). */
const WIDE = 1024;
const GAP = 14;
const CARD_WIDTH = 368;

interface Spot {
  left: number;
  top: number;
  width: number;
  height: number;
  /** Раздел спрятан под «Ещё». */
  inMore: boolean;
}

/**
 * Закладка раздела, которую видно сейчас: слева на компьютере, внизу на телефоне. Раздел не поместился
 * вниз — показываем на «Ещё», он там.
 */
function findTab(to: string): HTMLElement | null {
  const visible = (selector: string) =>
    [...document.querySelectorAll<HTMLElement>(selector)].find(
      (element) => element.getBoundingClientRect().width > 0,
    ) ?? null;
  return visible(`[data-tour="${to}"]`) ?? visible('[data-tour="more"]');
}

/**
 * Быстрый обзор кабинета. Каждый шаг открывает настоящий раздел, подсвечивает его закладку и говорит
 * о нём одну мысль. Закрыть можно в любой момент: крестик или Escape; стрелки — вперёд и назад.
 */
export default function Tour() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const user = useAuth((state) => state.user);
  const skills = useWorkspace((state) => state.skills);
  const scenarios = useWorkspace((state) => state.scenarios);
  const finish = useTour((state) => state.finish);
  const steps = useMemo(() => tourSteps({ skills, scenarios }), [skills, scenarios]);
  const [at, setAt] = useState(0);
  const index = Math.min(at, steps.length - 1);
  const step = steps[index]!;
  const last = index === steps.length - 1;
  const [spot, setSpot] = useState<Spot | null>(null);
  const [cardHeight, setCardHeight] = useState(0);
  const card = useRef<HTMLDivElement>(null);
  useFocusTrap(card, true);
  // Фокус — на «Дальше»: обзор проходится одним Enter.
  useEffect(() => {
    card.current?.querySelector<HTMLElement>('[data-tour-next]')?.focus({ preventScroll: true });
  }, [index]);

  // Раздел шага открывается за обзором. История браузера не растёт: «Назад» вернёт туда, откуда начали.
  useEffect(() => {
    if (pathname !== step.to) navigate(step.to, { replace: index > 0 });
    // Только при смене шага: сам адрес обзор не удерживает.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step.to, index]);

  const measure = useCallback(() => {
    setCardHeight(card.current?.offsetHeight ?? 0);
    const tab = step.id === 'bot' ? null : findTab(step.to);
    if (!tab) {
      setSpot(null);
      return;
    }
    tab.scrollIntoView?.({ block: 'nearest' });
    const { left, top, width, height } = tab.getBoundingClientRect();
    setSpot({ left, top, width, height, inMore: tab.dataset.tour === 'more' });
  }, [step.id, step.to]);
  useLayoutEffect(() => {
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [measure, steps, pathname]);

  const close = useCallback(() => {
    if (user) finish(user.id);
  }, [finish, user]);
  const go = useCallback(
    (to: number) => setAt(Math.max(0, Math.min(to, steps.length - 1))),
    [steps.length],
  );
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
      if (event.key === 'ArrowRight') go(index + 1);
      if (event.key === 'ArrowLeft') go(index - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, go, index]);

  const wide = typeof window !== 'undefined' && window.innerWidth >= WIDE;
  const place =
    spot && wide
      ? {
          left: spot.left + spot.width + GAP,
          // Карточка не выходит за нижний край: у нижних закладок она поднимается.
          top: Math.max(16, Math.min(spot.top - 8, window.innerHeight - cardHeight - 16)),
          width: CARD_WIDTH,
        }
      : wide
        ? { left: '50%', top: '50%', width: CARD_WIDTH, transform: 'translate(-50%, -50%)' }
        : { left: 12, right: 12, bottom: 'calc(3.5rem + env(safe-area-inset-bottom) + 14px)' };

  return (
    <div className="fixed inset-0 z-[var(--z-modal)]" data-testid="tour">
      {spot ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute rounded-md shadow-[0_0_0_200vmax_var(--tour-dim)] outline-3 outline-accent transition-[left,top,width,height] duration-200"
          style={{
            left: spot.left + 2,
            top: spot.top + 2,
            width: spot.width - 4,
            height: spot.height - 4,
          }}
        />
      ) : (
        <div aria-hidden="true" className="absolute inset-0 bg-[var(--tour-dim)]" />
      )}
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-title"
        aria-describedby="tour-text"
        tabIndex={-1}
        className="absolute max-h-[calc(100dvh-5.5rem)] overflow-y-auto rounded-md bg-canvas p-5 text-text shadow-[var(--elev-3)] outline-none"
        style={place}
      >
        <div aria-live="polite">
          <div className="flex items-start justify-between gap-4">
            <h2 id="tour-title" className="font-display text-[30px] leading-[1.05] font-bold">
              {t(step.title)}
            </h2>
            <IconButton label={t('tour.close')} onClick={close} className="-mt-1.5 -mr-2">
              <CloseIcon className="size-5" />
            </IconButton>
          </div>
          <p id="tour-text" className="mt-2 text-[16px] leading-6">
            {t(step.text)}
          </p>
          {spot?.inMore ? (
            <p className="mt-2 text-[14px] leading-5 text-muted">{t('tour.inMore')}</p>
          ) : null}
          {step.says.length > 0 ? (
            <div className="mt-3 border-t border-rule pt-3">
              <p className="text-[14px] leading-5 text-muted">
                {t(last ? 'tour.example' : 'tour.say')}
              </p>
              <ul className="mt-1 flex flex-col gap-1 text-[16px] leading-6 font-medium text-accent">
                {step.says.map((key) => (
                  <li key={key}>{t(key)}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
        {last ? (
          <div className="mt-4">
            {user?.telegramChatId ? (
              <a
                href={BOT_URL}
                target="_blank"
                rel="noreferrer"
                onClick={close}
                className={buttonClasses({ variant: 'outline', size: 'md' })}
              >
                {t('tour.bot.open')}
              </a>
            ) : (
              <Link
                to="/settings#telegram"
                onClick={close}
                className={buttonClasses({ variant: 'outline', size: 'md' })}
              >
                {t('tour.bot.link')}
              </Link>
            )}
          </div>
        ) : null}
        <div className="mt-5 flex items-center gap-2">
          <span className="mr-auto text-[14px] text-muted tabular-nums">
            {t('tour.progress', { at: index + 1, of: steps.length })}
          </span>
          {index > 0 ? (
            <Button variant="ghost" size="md" onClick={() => go(index - 1)}>
              {t('tour.back')}
            </Button>
          ) : null}
          <Button size="md" data-tour-next onClick={() => (last ? close() : go(index + 1))}>
            {t(last ? 'tour.done' : 'tour.next')}
          </Button>
        </div>
      </div>
    </div>
  );
}
