import { useEffect, useState } from 'react';
import { setBuilderAuthToken } from '@/features/builder/api';
import { useTranslation } from '@/i18n';
import { InboxFeed, InboxOpenProvider } from '@/pages/inbox/inbox-page';
import { RecentActions } from '@/pages/scenarios/recent-actions';
import { useMiniApp } from './shared';

/**
 * «Входящие» в Mini App (docs/PRODUCT_V2.md, 3.3, шаг 3a-3): та же лента и те же кнопки, что на
 * сайте (`/inbox`). Запросы идут с токеном Mini App — тем же, что выдаёт вход на сайте; «Открыть
 * разговор» открывает кабинет агента на сайте во внешнем браузере. Сверху — решения, которых ждут
 * сценарии (docs/CORE_V3.md, раздел 6); сценарии аккаунту не открыты — раздела нет.
 */
export function InboxTab() {
  const { t } = useTranslation();
  const { app, token, openSite } = useMiniApp();
  // Лента грузится только после того, как клиент Builder получил токен: эффект дочернего
  // компонента иначе сработал бы раньше и ушёл без входа.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setBuilderAuthToken(token);
    setReady(true);
    return () => setBuilderAuthToken(null);
  }, [token]);

  return (
    <div>
      <p className="text-[14px] leading-5 text-muted">{t('tg.inboxLead')}</p>
      {ready ? (
        <>
          <RecentActions
            title="scenarios.journal.waiting"
            waiting
            open={(path) => void openSite(path)}
            openUrl={(url) => app.openLink(url)}
          />
          <InboxOpenProvider open={(path) => void openSite(path)}>
            <InboxFeed />
          </InboxOpenProvider>
        </>
      ) : null}
    </div>
  );
}
