import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { createAnalysis, DiscoveryApiError } from '@/features/discovery/api';
import {
  DISCOVERY_TEXT_MAX,
  DISCOVERY_TEXT_MIN,
  DISCOVERY_TEXT_WARN,
  clearDraft,
  forgetStartKey,
  readDraft,
  saveDraft,
  startKey,
} from '@/features/discovery/draft';
import { DEFAULT_DAY } from '@/features/discovery/example-days';
import {
  applyIndustryStarter,
  INDUSTRIES,
  isIndustryStarter,
  type Industry,
} from '@/features/discovery/industries';
import { useTranslation } from '@/i18n';
import { cn } from '@/lib/cn';
import { ErrorNotice } from '@/pages/analysis/error-notice';
import { DayPrintout } from './day-printout';
import { HomeSections } from './home-sections';

/** Поле растёт вместе с текстом, но не выше этой высоты — дальше прокрутка внутри поля. */
const MAX_FIELD_HEIGHT = 360;

/** Ссылку на сайт сервер прочитает сам — такое короткое описание тоже принимается. */
const LINK_PATTERN = /(https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(ru|kz|com|org|net|by|uz|shop|store)\b/i;

/**
 * Главная: Business Discovery. Первый экран — одно действие: рассказать о своём бизнесе.
 * Отправка сразу запускает бесплатный анализ (без регистрации, гостевой сеанс этого браузера);
 * если бесплатный на сегодня недоступен — ведёт на страницу выбора (/analyses/new).
 * Остальные разделы — ниже первого экрана и ему не мешают.
 */
export function HomePage() {
  const { t, language } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const fieldId = useId();
  const hintId = useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(() => readDraft()?.text ?? '');
  const [industry, setIndustry] = useState<Industry | null>(null);
  const [touched, setTouched] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const trimmed = text.trim();
  const tooLong = text.length > DISCOVERY_TEXT_MAX;
  // Одна только первая фраза отрасли — ещё не описание бизнеса.
  const tooShort =
    (trimmed.length < DISCOVERY_TEXT_MIN && !LINK_PATTERN.test(trimmed)) ||
    isIndustryStarter(trimmed);
  const canSubmit = !tooShort && !tooLong && !starting;

  // Черновик переживает перезагрузку страницы и вход в аккаунт.
  useEffect(() => {
    saveDraft(text);
  }, [text]);

  // Ссылки шапки «Как это работает» и «Решения» ведут к разделам ниже первого экрана.
  useEffect(() => {
    if (!location.hash) return;
    document.getElementById(location.hash.slice(1))?.scrollIntoView?.({ behavior: 'smooth' });
  }, [location.hash, location.key]);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    // Пустое поле не растёт под длинную подсказку: на телефоне кнопка остаётся на первом экране.
    if (!text) {
      field.style.height = '';
      return;
    }
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, MAX_FIELD_HEIGHT)}px`;
  }, [text]);

  const focusEnd = () =>
    requestAnimationFrame(() => {
      const field = fieldRef.current;
      if (!field) return;
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    });

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (starting) return;
    setTouched(true);
    setError(null);
    if (tooShort || tooLong) {
      fieldRef.current?.focus();
      return;
    }
    saveDraft(text);
    setStarting(true);
    try {
      // Режим не указан — сервер запускает бесплатный анализ, если он сегодня доступен.
      const analysis = await createAnalysis({ text, language }, startKey(text, 'free'));
      clearDraft();
      forgetStartKey();
      navigate(`/analyses/${analysis.id}`);
    } catch (caught) {
      forgetStartKey();
      setStarting(false);
      // Бесплатный на сегодня израсходован: страница выбора объяснит почему и предложит варианты.
      if (caught instanceof DiscoveryApiError && caught.code === 'free_unavailable') {
        navigate('/analyses/new');
        return;
      }
      if (caught instanceof DiscoveryApiError && caught.code === 'text_too_short') {
        fieldRef.current?.focus();
      }
      setError(caught);
    }
  };

  const chooseIndustry = (item: Industry) => {
    const next = industry?.id === item.id ? null : item;
    setIndustry(next);
    if (next) {
      setText((current) => applyIndustryStarter(current, next, language));
      setTouched(false);
      focusEnd();
    }
  };

  const showShortError = touched && tooShort;
  const invalid = tooLong || showShortError;

  return (
    <>
      {/* Зелёный стол: слева человек рассказывает, справа — лист, который напечатал бы Ketner. */}
      <section aria-labelledby="home-title" className="overflow-clip bg-desk">
        <div className="mx-auto grid w-full max-w-[1240px] gap-x-14 gap-y-12 px-4 sm:px-6 lg:min-h-[calc(100svh-4rem)] lg:grid-cols-[minmax(0,1fr)_minmax(0,34rem)] lg:px-8">
          <div className="flex min-w-0 flex-col pt-10 lg:justify-center lg:py-14">
            <div className="on-desk">
              <h1 id="home-title" className="t-display">
                <span className="block">{t('discoveryHome.titleA')}</span>{' '}
                <span className="block">{t('discoveryHome.titleB')}</span>
              </h1>
              <p className="mt-5 max-w-[34rem] text-[18px] leading-[1.5] text-pretty text-text">
                {t('discoveryHome.subtitle')}
              </p>
            </div>

            <form onSubmit={(event) => void submit(event)} className="mt-8" noValidate>
              <div
                className={cn(
                  'rounded-md bg-surface focus-within:outline-3 focus-within:outline-offset-3 focus-within:outline-white',
                  invalid && 'outline-3 outline-offset-3 outline-[#ffc2b8]',
                )}
              >
                <label htmlFor={fieldId} className="t-section block px-4 pt-4 sm:px-5">
                  {t('discoveryHome.fieldLabel')}
                </label>
                <textarea
                  id={fieldId}
                  ref={fieldRef}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void submit();
                  }}
                  rows={4}
                  placeholder={t('discoveryHome.placeholder')}
                  aria-describedby={hintId}
                  aria-invalid={invalid || undefined}
                  className="block max-h-[360px] min-h-[7.5rem] w-full resize-none bg-transparent px-4 pt-2 pb-2 text-[17px] leading-[1.5] text-text placeholder:text-subtle focus:outline-none sm:px-5"
                />
                <div className="flex flex-col gap-3 px-4 pb-4 sm:flex-row sm:items-center sm:justify-between sm:px-5 sm:pb-5">
                  <p
                    id={hintId}
                    className={cn(
                      'text-[14px] leading-5',
                      invalid ? 'text-danger-text' : 'text-subtle',
                    )}
                    role={invalid ? 'alert' : undefined}
                  >
                    {tooLong
                      ? t('discoveryHome.tooLong', {
                          max: DISCOVERY_TEXT_MAX.toLocaleString(language),
                          over: (text.length - DISCOVERY_TEXT_MAX).toLocaleString(language),
                        })
                      : showShortError
                        ? t('discoveryHome.empty')
                        : text.length >= DISCOVERY_TEXT_WARN
                          ? t('discoveryHome.counter', {
                              count: text.length.toLocaleString(language),
                              max: DISCOVERY_TEXT_MAX.toLocaleString(language),
                            })
                          : t('discoveryHome.hint')}
                  </p>
                  <Button
                    type="submit"
                    size="lg"
                    loading={starting}
                    aria-disabled={!canSubmit || undefined}
                    className="max-sm:w-full"
                  >
                    {starting ? t('discoveryHome.starting') : t('discoveryHome.submit')}
                  </Button>
                </div>
              </div>
            </form>

            {error ? (
              <div className="mt-4 rounded-md bg-surface">
                <ErrorNotice error={error} redirect="/" />
              </div>
            ) : null}

            <div className="on-desk mt-5">
              <div
                role="group"
                aria-label={t('discoveryHome.industriesLabel')}
                className="flex flex-wrap gap-x-5 gap-y-0.5"
              >
                {INDUSTRIES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={industry?.id === item.id}
                    onClick={() => chooseIndustry(item)}
                    className={cn(
                      'inline-flex min-h-9 items-center text-[15px] underline-offset-[6px] max-md:min-h-11',
                      industry?.id === item.id
                        ? 'font-semibold text-text underline decoration-2'
                        : 'text-muted underline decoration-stroke-strong hover:text-text hover:decoration-current',
                    )}
                  >
                    {item.label[language]}
                  </button>
                ))}
              </div>

              {industry ? (
                <div aria-live="polite" className="mt-4">
                  <p className="text-[15px] font-semibold text-text">
                    {t('discoveryHome.promptsTitle')}
                  </p>
                  <ul className="mt-1 list-disc pl-5 text-[15px] leading-6 text-text marker:text-muted">
                    {industry.prompts[language].map((prompt) => (
                      <li key={prompt}>{prompt}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <p className="mt-4 text-[15px] leading-6 text-muted">{t('discoveryHome.freeNote')}</p>
            </div>
          </div>

          <div className="min-w-0 max-lg:pb-12">
            <DayPrintout
              industry={industry?.id ?? DEFAULT_DAY}
              feeding={industry !== null}
              className="lg:h-full"
            />
          </div>
        </div>
      </section>

      <HomeSections />
    </>
  );
}
