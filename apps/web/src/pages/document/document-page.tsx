import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { buttonClasses } from '@/components/ui/button-classes';
import { Spinner } from '@/components/ui/spinner';
import { getAuthToken } from '@/features/auth/auth-store';
import { usePreferences } from '@/features/preferences/preferences-store';
import { API_BASE } from '@/lib/api-config';
import { cn } from '@/lib/cn';
import { useDocumentTitle } from '@/lib/use-document-title';
import { money } from '@/pages/sales/format';

/** Ответ `GET /api/d/:secret` (docs/api.md): тексты уже такие, как в PDF. */
interface SharedDocument {
  business: { name: string; details: string };
  title: string;
  customer: string | null;
  before: string;
  after: string;
  lines: Array<{
    title: string;
    qty: number;
    unit: string | null;
    price: number | null;
    discount: number;
    total: number | null;
  }>;
  total: number | null;
  currency: string;
  footer: string | null;
  /** Текст бизнеса целиком: шапка и подписи в нём уже есть. */
  own: boolean;
}

type State = 'loading' | 'missing' | 'failed' | SharedDocument;

/**
 * Документ по ссылке `/d/<секрет>` (docs/SKILLS_V4.md, 4.2): его открывает клиент бизнеса, без входа. Меню
 * сайта и ссылок внутрь Ketner нет. Документ на русском, поэтому и подписи — на русском.
 */
export function DocumentPage() {
  const { secret = '' } = useParams();
  const [state, setState] = useState<State>('loading');
  const [attempt, setAttempt] = useState(0);
  const path = `${API_BASE}/d/${encodeURIComponent(secret)}`;
  useDocumentTitle(typeof state === 'object' ? state.title : 'Документ');

  // Документ читают и печатают на светлом; выбор темы на сайте Ketner не меняем и не сохраняем.
  useEffect(() => usePreferences.setState({ theme: 'light' }), []);

  useEffect(() => {
    const abort = new AbortController();
    const token = getAuthToken();
    // Вход нужен только затем, чтобы владелец не получил «клиент открыл» о самом себе.
    fetch(path, {
      signal: abort.signal,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async (response) =>
        setState(
          response.ok
            ? ((await response.json()) as SharedDocument)
            : response.status === 404
              ? 'missing'
              : 'failed',
        ),
      )
      .catch(() => {
        if (!abort.signal.aborted) setState('failed');
      });
    return () => abort.abort();
  }, [path, attempt]);

  return (
    <main className="min-h-dvh bg-surface-2/50 px-4 py-6 text-text md:py-12">
      {state === 'loading' ? (
        <div className="flex justify-center pt-24">
          <Spinner />
        </div>
      ) : state === 'missing' ? (
        <Notice title="Ссылка больше не открывается">
          Её отозвали, срок вышел или документ сейчас правят. Попросите новую ссылку у того, кто её
          прислал.
        </Notice>
      ) : state === 'failed' ? (
        <Notice title="Не получилось открыть">
          <button
            type="button"
            className={buttonClasses({ variant: 'secondary' })}
            onClick={() => {
              setState('loading');
              setAttempt((value) => value + 1);
            }}
          >
            Попробовать ещё раз
          </button>
        </Notice>
      ) : (
        <Offer offer={state} pdf={`${path}/pdf`} />
      )}
    </main>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section role="alert" className="mx-auto flex max-w-md flex-col gap-3 pt-16 text-center">
      <h1 className="text-xl font-semibold text-balance">{title}</h1>
      <div className="text-[15px] leading-7 text-muted">{children}</div>
    </section>
  );
}

const count = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });

function Offer({ offer, pdf }: { offer: SharedDocument; pdf: string }) {
  const sum = (value: number | null) => (value === null ? '—' : money(value, offer.currency, 'ru'));
  return (
    <article className="mx-auto flex max-w-2xl flex-col gap-6 rounded-2xl border border-stroke bg-surface p-5 md:p-10">
      <header className={offer.own ? 'sr-only' : 'flex flex-col gap-4'}>
        <div>
          <p className="font-semibold break-words">{offer.business.name}</p>
          {offer.business.details ? (
            <p className="text-[13px] leading-5 break-words whitespace-pre-line text-muted">
              {offer.business.details}
            </p>
          ) : null}
        </div>
        <div>
          <h1 className="text-xl font-semibold text-balance md:text-2xl">{offer.title}</h1>
          {offer.customer ? (
            <p className="mt-1 text-[15px] break-words text-muted">Для: {offer.customer}</p>
          ) : null}
        </div>
      </header>
      {offer.before ? <Text>{offer.before}</Text> : null}
      {offer.lines.length > 0 ? (
        <div>
          <ul className="divide-y divide-stroke border-y border-stroke">
            {offer.lines.map((line, at) => (
              <li key={at} className="flex items-baseline justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="text-[15px] leading-6 break-words">{line.title}</p>
                  <p className="text-[13px] leading-5 text-muted">
                    {count.format(line.qty)}
                    {line.unit ? ` ${line.unit}` : ''} × {sum(line.price)}
                    {line.discount > 0 ? `, скидка ${count.format(line.discount)}%` : ''}
                  </p>
                </div>
                <p className="shrink-0 text-[15px] tabular-nums">{sum(line.total)}</p>
              </li>
            ))}
          </ul>
          <p className="flex justify-between gap-4 pt-4 text-lg font-semibold">
            <span>Итого</span>
            <span className="tabular-nums">{sum(offer.total)}</span>
          </p>
        </div>
      ) : null}
      {offer.after ? <Text>{offer.after}</Text> : null}
      {offer.footer ? <p className="text-[13px] text-muted">{offer.footer}</p> : null}
      <a href={pdf} download className={cn(buttonClasses({ variant: 'secondary' }), 'self-start')}>
        Скачать PDF
      </a>
    </article>
  );
}

const Text = ({ children }: { children: string }) => (
  <p className="text-[15px] leading-7 break-words whitespace-pre-line">{children}</p>
);
