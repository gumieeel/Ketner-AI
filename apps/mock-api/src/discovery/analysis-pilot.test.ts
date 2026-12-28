/**
 * Анализ v2 (B7, docs/ANALYSIS_V2.md): промпт v2 у всех; поиск возможностей по тарифу — Claude
 * Sonnet 5.5 (effort medium), без тарифа — GPT-6 Luna; переключатель в pilot.ts, по умолчанию включён.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANALYSIS_V2_ENABLED, analysisV2Enabled, setAnalysisV2ForTests } from './pilot.js';
import { estimateStages, PILOT_DISCOVERY, stagePolicy } from './model-policy.js';
import { discoverySystemPrompt } from './prompts.js';

test('политика: поиск возможностей v2 — по тарифу Sonnet medium, без тарифа Luna; разбор и план — как у режима', () => {
  for (const language of ['ru', 'en'] as const) {
    const current = stagePolicy('free', 'discovery', language);
    assert.equal(current.modelId, 'ketner-mini');
    assert.equal(current.reasoningEffort, 'low');
    const free = stagePolicy('free', 'discovery', language, undefined, { pilot: true });
    assert.deepEqual(
      [free.modelId, free.reasoningEffort, free.maxOutputTokens],
      ['ketner-mini', 'low', 8_192],
    );
    const pilot = stagePolicy('paid', 'discovery', language, undefined, { pilot: true });
    assert.equal(pilot.modelId, PILOT_DISCOVERY.modelId);
    assert.equal(pilot.modelId, 'claude-sonnet-5.5');
    assert.equal(pilot.reasoningEffort, 'medium');
    assert.equal(pilot.maxOutputTokens, 9_500);
    assert.ok(pilot.capUsd > current.capUsd * 10, 'потолок пилота — потолок Sonnet');
    for (const stage of ['context', 'plan'] as const) {
      assert.deepEqual(
        stagePolicy('free', stage, language, undefined, { pilot: true }),
        stagePolicy('free', stage, language),
        stage,
      );
    }
  }
  assert.ok(
    estimateStages('free', ['discovery'], 'ru', undefined, { pilot: true }).maxUsd >
      estimateStages('free', ['discovery'], 'ru').maxUsd,
  );
});

test('промпт пилота: процесс вместо чат-бота, порядок по ценности, «скоро» честно; текущий не меняется', () => {
  for (const language of ['ru', 'en'] as const) {
    const current = discoverySystemPrompt(language, 'catalog');
    const pilot = discoverySystemPrompt(language, 'catalog', 'pilot');
    assert.notEqual(pilot, current);
    assert.equal(discoverySystemPrompt(language, 'catalog', 'current'), current);
    if (language === 'ru') {
      assert.match(current, /Порядок — от самых полезных и простых в старте/);
      assert.match(current, /Не обещай автоматизацию, которой нет в каталоге/);
      assert.doesNotMatch(pilot, /простых в старте/);
      assert.doesNotMatch(pilot, /Не обещай автоматизацию, которой нет в каталоге/);
      assert.match(pilot, /по ценности для этого бизнеса/);
      assert.match(pilot, /событие → шаги → результат/);
      assert.match(pilot, /Сервер пометит их «скоро»/);
    } else {
      assert.doesNotMatch(pilot, /easiest to start/);
      assert.match(pilot, /Order by value to this business/);
      assert.match(pilot, /trigger → steps → result/);
      assert.match(pilot, /The server marks them «soon»/);
    }
  }
});

test('переключатель: по умолчанию включён для всех; выключается только в коде (в тестах — подменой)', (t) => {
  t.after(() => setAnalysisV2ForTests(null));
  assert.equal(ANALYSIS_V2_ENABLED, true);
  assert.equal(analysisV2Enabled(), true);
  setAnalysisV2ForTests(false);
  assert.equal(analysisV2Enabled(), false);
});

test('сравнение моделей: другая модель поиска при правилах v2 — только для поиска и только с v2', () => {
  const luna = { modelId: 'ketner-mini', reasoningEffort: 'medium' as const };
  const discovery = stagePolicy('free', 'discovery', 'ru', undefined, {
    pilot: true,
    discoveryModel: luna,
  });
  assert.equal(discovery.modelId, 'ketner-mini');
  assert.equal(discovery.reasoningEffort, 'medium');
  assert.ok(
    discovery.capUsd < stagePolicy('paid', 'discovery', 'ru', undefined, { pilot: true }).capUsd,
  );
  // Разбор и план — как у режима; без v2 подмена не действует.
  assert.deepEqual(
    stagePolicy('free', 'context', 'ru', undefined, { pilot: true, discoveryModel: luna }),
    stagePolicy('free', 'context', 'ru'),
  );
  assert.equal(
    stagePolicy('free', 'discovery', 'ru', undefined, {
      discoveryModel: { modelId: 'claude-sonnet-5.5', reasoningEffort: 'high' },
    }).modelId,
    'ketner-mini',
  );
});
