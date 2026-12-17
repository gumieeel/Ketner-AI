import { useEffect, useState } from 'react';
import { fetchDemoAgents, type DemoAgent } from '@/features/demo/api';
import { useTranslation } from '@/i18n';
import { EMPTY_CHAT, type ChatState } from '@/features/demo/chat-state';
import { DemoChat } from '@/pages/home/demo-agents-section';

/**
 * Демо-агент этой ниши (очередь E, docs/DEMO_AGENTS.md) на странице `/for/<id>`: тот же чат, что на
 * главной, только без вкладок. Каталог запрашивается в браузере; при отрисовке для поисковиков, при
 * выключенном демо или недоступном сервере раздела нет — страница работает без него.
 */
export function NicheDemo({ id, cta }: { id: string; cta: { to: string; label: string } }) {
  const { t, language } = useTranslation();
  const [agent, setAgent] = useState<DemoAgent | null>(null);
  const [chat, setChat] = useState<{ language: string; state: ChatState }>({
    language,
    state: EMPTY_CHAT,
  });

  useEffect(() => {
    let alive = true;
    // Новый язык — новый агент и разговор с чистого листа.
    setAgent(null);
    setChat({ language, state: EMPTY_CHAT });
    fetchDemoAgents(language)
      .then((list) => {
        if (alive) setAgent(list.find((item) => item.id === id) ?? null);
      })
      .catch(() => {
        if (alive) setAgent(null);
      });
    return () => {
      alive = false;
    };
  }, [id, language]);

  if (!agent) return null;
  return (
    <section id="demo" aria-labelledby="niche-demo-title" className="scroll-mt-24">
      <h2 id="niche-demo-title" className="t-title text-text">
        {t('niche.demoTitle')}
      </h2>
      <p className="mt-2 max-w-[44rem] text-[15px] leading-7 text-muted">{t('niche.demoLead')}</p>
      <div className="mt-6">
        <DemoChat
          agent={agent}
          chat={chat.language === language ? chat.state : EMPTY_CHAT}
          update={(change) =>
            setChat((current) =>
              current.language === language ? { language, state: change(current.state) } : current,
            )
          }
          cta={cta}
        />
      </div>
    </section>
  );
}
