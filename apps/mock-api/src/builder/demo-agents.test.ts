import assert from 'node:assert/strict';
import test from 'node:test';
import { DEMO_IDS, demoAgent, demoCatalog, demoInstructions, isDemoId } from './demo-agents.js';
import { placeholdersLeft, STARTER_IDS } from './starters.js';

// Демо-агенты лендинга (docs/DEMO_AGENTS.md): те же заготовки, вымышленный бизнес, правила демо.

test('демо: по агенту на каждую заготовку, на двух языках, без меток и с пометкой «демо»', () => {
  assert.deepEqual([...DEMO_IDS], [...STARTER_IDS]);
  for (const id of DEMO_IDS) {
    for (const language of ['ru', 'en'] as const) {
      const agent = demoAgent(id, language);
      const where = `${id}/${language}`;
      assert.equal(
        placeholdersLeft(agent.config, {
          greeting: agent.greeting,
          quickReplies: agent.quickReplies,
        }),
        0,
        where,
      );
      assert.match(agent.name, language === 'ru' ? /\(демо\)$/ : /\(demo\)$/, where);
      assert.equal(agent.config.name, agent.name, where);
      assert.equal(agent.config.language, language, where);
      // Адрес явно вымышленный; телефонов, почты и ссылок нет.
      assert.match(
        agent.config.knowledge,
        language === 'ru' ? /ул\. Примерная/ : /Sample St/,
        where,
      );
      assert.doesNotMatch(agent.config.knowledge, /\+?\d[\d ()-]{9,}\d|@|https?:\/\/|www\./, where);
    }
  }
  assert.equal(isDemoId('beauty'), true);
  assert.equal(isDemoId('casino'), false);
  assert.equal(isDemoId(undefined), false);
});

test('демо: каталог — только то, что видит посетитель; промпт строго по теме и с правилами демо', () => {
  const catalog = demoCatalog('ru');
  assert.equal(catalog.length, 6);
  assert.deepEqual(Object.keys(catalog[0]!).sort(), [
    'greeting',
    'id',
    'label',
    'name',
    'quickReplies',
  ]);
  assert.equal(catalog[0]?.label, 'Салон красоты или барбершоп');

  const ru = demoInstructions(demoAgent('beauty', 'ru'));
  assert.match(ru, /Это демонстрация на сайте Ketner AI, бизнес вымышленный/);
  assert.match(ru, /Никогда не говори, что запись, заказ или заявка созданы/);
  assert.match(ru, /Строго: ты не ассистент общего назначения/);
  assert.match(ru, /ул\. Примерная, 1/);
  assert.doesNotMatch(ru, /ЗАПОЛНИТЕ/);
  const en = demoInstructions(demoAgent('shop', 'en'));
  assert.match(en, /This is a demo on the Ketner AI website/);
  assert.match(en, /Strictly: you are not a general-purpose assistant/);
});
