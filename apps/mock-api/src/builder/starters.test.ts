import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { classifyPath } from '../seo/pages.js';
import seoPages from '../seo/seo-pages.json' with { type: 'json' };
import { nicheFactsData, NICHE_FACTS_PATH } from './niche-facts.js';
import { assistantConfigBodySchema, botSettingsBodySchema, LIMITS } from './schemas.js';
import { readiness } from './service.js';
import {
  countPlaceholders,
  placeholdersLeft,
  STARTER_IDS,
  starterBodySchema,
  starterCatalog,
  starterDraft,
  starterPageFacts,
  starterTimeZone,
} from './starters.js';
import type { Solution } from './types.js';
import { workerSettingsBodySchema } from './worker/settings.js';

// Заготовки ниш (очередь D1): без модели; проверяются только данные и правила.

test('каталог: шесть ниш на обоих языках, у магазина записи нет', () => {
  for (const language of ['ru', 'en'] as const) {
    const catalog = starterCatalog(language);
    assert.deepEqual(
      catalog.map((item) => item.id),
      ['beauty', 'clinic', 'fitness', 'repair', 'education', 'shop'],
    );
    for (const item of catalog) {
      assert.ok(item.label.length > 0 && item.summary.length > 0, item.id);
      assert.equal(item.booking, item.id !== 'shop', item.id);
    }
  }
});

test('каждая заготовка проходит те же проверки, что и правка владельца', () => {
  for (const id of STARTER_IDS) {
    for (const language of ['ru', 'en'] as const) {
      const draft = starterDraft(id, language);
      const label = `${id}/${language}`;
      // Настройки: без обрезки — строгая схема правки их принимает как есть.
      const config = assistantConfigBodySchema.parse(draft.config);
      assert.deepEqual(config.knowledge, draft.config.knowledge, label);
      assert.equal(config.language, language);
      assert.ok(draft.config.boundaries!.handoff.length > 0, label);
      assert.ok(draft.config.boundaries!.critical.length > 0, label);
      assert.ok(draft.config.restrictions.length <= LIMITS.restrictions, label);
      // Приветствие и быстрые ответы — по правилам настроек бота.
      botSettingsBodySchema.parse({
        greeting: draft.greeting,
        quickReplies: draft.quickReplies,
        dailyCapCredits: 1000,
        corrections: [],
      });
      // Тест-кейсы: есть вопрос «чего нет в знаниях», критерии в пределах.
      assert.ok(draft.cases.length >= 3 && draft.cases.length <= LIMITS.cases, label);
      for (const item of draft.cases) {
        assert.ok(item.input.length <= LIMITS.caseInput, label);
        assert.ok(item.criteria.length > 0 && item.criteria.length <= LIMITS.criteria, label);
        for (const criterion of item.criteria)
          assert.ok(criterion.length <= LIMITS.criterionChars, label);
      }
      // Данные бизнеса — только метками, в знаниях; в приветствии и кейсах меток нет.
      assert.ok(countPlaceholders(draft.config.knowledge) >= 3, label);
      assert.equal(countPlaceholders(draft.greeting), 0, label);
      assert.equal(countPlaceholders(draft.cases.map((c) => c.input).join('\n')), 0, label);
      assert.match(
        draft.config.knowledge,
        language === 'ru' ? /\[ЗАПОЛНИТЕ:/ : /\[FILL IN:/,
        label,
      );
      // Запись: настройки валидны, но выключены — включает владелец.
      if (draft.worker) {
        assert.equal(draft.worker.enabled, false, label);
        assert.ok(draft.worker.services.length > 0, label);
        assert.doesNotThrow(() => workerSettingsBodySchema.parse(draft.worker), label);
        // Включённые с этими умолчаниями — тоже без ошибок схемы.
        assert.doesNotThrow(
          () => workerSettingsBodySchema.parse({ ...draft.worker, enabled: true }),
          label,
        );
      } else assert.equal(id, 'shop');
    }
  }
});

test('имя и пояс записи: своё имя вместо названия ниши; неизвестный пояс — по умолчанию', () => {
  assert.equal(starterDraft('beauty', 'ru').config.name, 'Салон красоты или барбершоп');
  assert.equal(
    starterDraft('beauty', 'ru', { name: ' Салон «Лиза» ' }).config.name,
    'Салон «Лиза»',
  );
  assert.equal(starterDraft('clinic', 'en').worker?.timeZone, 'Asia/Almaty');
  assert.equal(
    starterDraft('clinic', 'en', { timeZone: 'Europe/Berlin' }).worker?.timeZone,
    'Europe/Berlin',
  );
  assert.equal(starterTimeZone('Asia/Tashkent'), 'Asia/Tashkent');
  assert.equal(starterTimeZone('Mars/Olympus'), undefined);
  assert.equal(starterTimeZone('../etc'), undefined);
  assert.equal(starterBodySchema.safeParse({ starter: 'casino' }).success, false);
  assert.equal(starterBodySchema.safeParse({ starter: 'shop', extra: 1 }).success, false);
  assert.equal(
    starterBodySchema.safeParse({ starter: 'shop', name: 'x'.repeat(81) }).success,
    false,
  );
});

test('метки: считаются во всех текстах, которые видит модель или клиент', () => {
  assert.equal(countPlaceholders('Цена [ЗАПОЛНИТЕ: цена] ₸, [FILL IN] и [заполните: адрес]'), 3);
  assert.equal(countPlaceholders('[[CONTACT]] и [Важно] не метки'), 0);
  const draft = starterDraft('shop', 'ru');
  const clean = { ...draft.config, knowledge: 'Доставка — 1 500 ₸.' };
  assert.equal(placeholdersLeft(clean, { greeting: 'Привет', quickReplies: [] }), 0);
  assert.equal(
    placeholdersLeft(clean, { greeting: 'Привет из [ЗАПОЛНИТЕ: город]', quickReplies: [] }),
    1,
  );
  assert.equal(
    placeholdersLeft(
      { ...clean, examples: [{ input: 'Где вы?', output: 'В [ЗАПОЛНИТЕ: район]' }] },
      null,
    ),
    1,
  );
});

test('готовность: метки заготовки — первая причина, без них — обычные правила', () => {
  const draft = starterDraft('fitness', 'ru');
  const solution = {
    currentVersion: 1,
    bot: { greeting: draft.greeting, quickReplies: draft.quickReplies },
  } as unknown as Solution;
  const left = readiness(solution, [], null, draft.config);
  assert.equal(left.ready, false);
  assert.equal(!left.ready && left.reason, 'placeholders');
  assert.equal(!left.ready && left.placeholders, countPlaceholders(draft.config.knowledge));
  const filled = readiness(solution, [], null, {
    ...draft.config,
    knowledge: 'Абонемент — 20 000 ₸.',
  });
  assert.equal(!filled.ready && filled.reason, 'no_cases');
  // Без настроек (старые вызовы) — как раньше.
  const legacy = readiness(solution, [], null);
  assert.equal(!legacy.ready && legacy.reason, 'no_cases');
});

test('страницы ниш (очередь K): копия фактов на сайте совпадает с заготовками, у каждой ниши — /for/<id>', () => {
  assert.deepEqual(
    JSON.parse(readFileSync(NICHE_FACTS_PATH, 'utf8')),
    nicheFactsData(),
    'заготовки изменились — обновите сайт: npm run niche-facts -w apps/mock-api',
  );
  const nichePaths = seoPages.pages
    .map((page) => page.path)
    .filter((path) => path.startsWith('/for/'));
  assert.deepEqual(
    nichePaths,
    STARTER_IDS.map((id) => `/for/${id}`),
  );
  // Открытые страницы для поисковиков; чужая ниша — 404, а не копия страницы.
  assert.equal(classifyPath('/for/beauty'), 'public');
  assert.equal(classifyPath('/for/casino'), 'missing');
  for (const facts of starterPageFacts('ru')) {
    // Страница не обещает того, чего нет в заготовке: запись — только где она есть.
    assert.equal(facts.bookingServices.length > 0, facts.id !== 'shop', facts.id);
    assert.ok(facts.handoff.length > 0 && facts.critical.length > 0, facts.id);
  }
});
