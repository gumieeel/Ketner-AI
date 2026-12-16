/**
 * Ответы поддельного OpenRouter для e2e:smoke (scripts/e2e-smoke.mjs). Этап узнаётся по системному
 * промпту; JSON этапов анализа — демо-шаблоны самого сервера (`dist/discovery/templates.js`), так
 * что ответы совпадают со схемами текущей версии. Ответ бота клиенту — с рассуждениями модели и
 * меткой `[[CONTACT]]`, как у настоящих моделей (#182).
 */

/** Факт из знаний бота, который посетитель должен получить в ответе. */
export const KNOWLEDGE_FACT = 'Стрижка — 4 500 тенге.';
export const BOT_TEXT = 'Стрижка стоит 4 500 тенге. Оставьте телефон — администратор перезвонит.';
/** Рассуждения с меткой и HTML внутри: клиент не должен увидеть ни то, ни другое. */
export const BOT_REASONING =
  'Visitor asks the price. Rules: put [[CONTACT]] last. <b>internal</b> notes.';

export const STAGES = [
  [
    'context',
    /Извлеки из описания структурированный профиль бизнеса|Extract a structured business profile/,
  ],
  ['discovery', /найди \d+–\d+ конкретных|find \d+–\d+ concrete ways/],
  ['plan', /консультант по внедрению|implementation consultant/],
  ['bot_draft', /настраиваешь бота для клиентов|configure a customer bot/],
  ['judge', /проверяешь ответ ИИ-помощника|check an AI assistant's answer/],
  ['bot_reply', /<knowledge>|<assistant_settings>/],
];

export function createReplies(templates) {
  return {
    stageOf(system) {
      return STAGES.find(([, pattern]) => pattern.test(system))?.[0] ?? 'unknown';
    },
    reply(stage, _body, lastUser) {
      switch (stage) {
        case 'context': {
          // Демо-профиль сервера, но клиенты пишут в WhatsApp: сервер сам добавит карточку
          // «агент для клиентов» (discovery/customer-bot-offer.ts) — она и идёт в мастер.
          const context = JSON.parse(templates.contextTemplate(lastUser, 'ru'));
          context.domain = 'Барбершоп';
          context.profile = {
            ...context.profile,
            customerChannels: ['whatsapp', 'website'],
          };
          context.questions = [];
          return { content: JSON.stringify(context) };
        }
        case 'discovery':
          return { content: templates.discoveryTemplate('ru') };
        case 'plan':
          return { content: templates.planTemplate('ru') };
        case 'bot_draft':
          return {
            content: JSON.stringify({
              name: 'Барбершоп «Канарейка»',
              purpose: 'Отвечает клиентам о ценах и записи',
              instructions:
                'Отвечай коротко. Если клиент хочет записаться — предложи оставить телефон.',
              tone: 'friendly',
              knowledge: KNOWLEDGE_FACT,
              greeting: 'Здравствуйте! Чем помочь?',
              quickReplies: ['Сколько стоит стрижка?'],
              examples: [],
              restrictions: ['Не обещать скидки'],
              handoff: ['Жалоба'],
              criticalErrors: ['Неверная цена'],
              testCases: [{ input: 'Сколько стоит стрижка?', criteria: ['Называет 4 500 тенге'] }],
            }),
          };
        case 'judge': {
          // Судья видит ответ бота: служебное в нём — провал каждого критерия.
          let payload = { criteria: [], answer: '' };
          try {
            payload = JSON.parse(
              /<user_data>\s*([\s\S]*?)\s*<\/user_data>/.exec(lastUser)?.[1] ?? '',
            );
          } catch {
            // не JSON — критериев нет, проверка не пройдёт
          }
          const clean = !/<\/?think|\[\[/i.test(String(payload.answer ?? ''));
          return {
            content: JSON.stringify({
              criteria: (payload.criteria ?? []).map((criterion) => ({
                criterion,
                met: clean,
                note: clean ? 'выполнено' : 'служебное в ответе',
              })),
              notes: '',
            }),
          };
        }
        case 'bot_reply':
          return { content: `${BOT_TEXT}\n[[CONTACT]]`, reasoning: BOT_REASONING };
        default:
          return { content: 'Ответ поддельной модели.' };
      }
    },
  };
}
