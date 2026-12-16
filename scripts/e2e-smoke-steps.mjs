/**
 * Шаги e2e:smoke (scripts/e2e-smoke.mjs) — по HTTP, как браузер и посетитель: регистрация, анализ,
 * мастер, запуск, посетитель, заявка, письмо владельцу.
 */
import { BOT_TEXT } from './e2e-smoke-replies.mjs';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
/** То, что клиент бота видеть не должен: рассуждения модели, служебные метки, их текст. */
const MARKERS = /<\/?think|\[\[|Visitor asks|internal<\/b>/i;

/** Код из письма, которое консольный почтовик напечатал в лог сервера. */
export function codeFromLog(log, email) {
  const codes = log
    .split('\n')
    .filter(
      (line) => line.includes(`письмо для ${email} —`) && /код (подтверждения|входа)/.test(line),
    )
    .map((line) => /\b(\d{6})\b/.exec(line)?.[1])
    .filter(Boolean);
  return codes.at(-1) ?? null;
}

/** Письма консольного почтовика из лога: адресат, тема, текст. */
export function mailsFromLog(log) {
  const parts = log.split('[mailer:dev] письмо для ').slice(1);
  return parts.map((part) => {
    const [head, ...rest] = part.split('\n');
    const [to, ...subject] = head.split(' — ');
    const text = rest.join('\n').split(/\n\[[a-z-]+[:\]]/)[0];
    return { to, subject: subject.join(' — '), text };
  });
}

export async function runSteps({ base, mails, check, until }) {
  const call = async (method, path, { headers = {}, body } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...JSON_HEADERS, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  };
  const expect = (result, status, label) => {
    check(
      result.status === status,
      `${label}: HTTP ${result.status}, ждали ${status} — ${result.text.slice(0, 300)}`,
    );
    return result.json;
  };

  const signup = async (email) => {
    const started = expect(
      await call('POST', '/api/auth/signup', {
        body: { email, password: 'e2e-password-123', name: 'E2E' },
      }),
      202,
      `регистрация ${email}`,
    );
    const code = await until(() => codeFromLog(mails(), email), `письмо с кодом для ${email}`);
    const verified = expect(
      await call('POST', '/api/auth/signup/verify', {
        body: { challengeId: started.challengeId, code },
      }),
      201,
      `код регистрации ${email}`,
    );
    const headers = { Authorization: `Bearer ${verified.token}` };
    const me = expect(await call('GET', '/api/auth/me', { headers }), 200, 'кто я');
    return { headers, userId: me.user.id, email };
  };

  // 1. Владелец бизнеса регистрируется и описывает бизнес.
  const owner = await signup('e2e-owner@example.test');
  const created = expect(
    await call('POST', '/api/analyses', {
      headers: { ...owner.headers, 'Idempotency-Key': 'e2e-smoke-analysis-1' },
      body: {
        text: 'У меня барбершоп. Клиенты пишут в WhatsApp и спрашивают цены и свободное время, отвечаю вручную весь день.',
      },
    }),
    202,
    'анализ',
  );
  const analysisId = created.analysis.id;
  const view = async () =>
    expect(
      await call('GET', `/api/analyses/${analysisId}`, { headers: owner.headers }),
      200,
      'анализ',
    );
  const report = await until(
    async () => {
      const current = (await view()).analysis;
      if (current.status === 'failed')
        check(false, `анализ упал: ${JSON.stringify(current).slice(0, 400)}`);
      if (current.status === 'needs_answers') {
        await call('POST', `/api/analyses/${analysisId}/continue`, {
          headers: owner.headers,
          body: { answers: {} },
        });
        return null;
      }
      return current.status === 'ready' ? current : null;
    },
    'отчёт анализа',
    60_000,
  );
  const card = report.opportunities.find((item) => item.recipe === 'customer_bot');
  check(card, 'в отчёте нет карточки «агент для клиентов» (recipe customer_bot)');

  // 2. Мастер: решение из карточки (черновик бота от модели), тест-кейсы, проверка.
  const created2 = await call('POST', '/api/solutions/from-opportunity', {
    headers: owner.headers,
    body: { analysisId, opportunityId: card.id, confirm: true },
  });
  check(
    [200, 201].includes(created2.status),
    `решение из карточки: HTTP ${created2.status} ${created2.text.slice(0, 300)}`,
  );
  const solutionId = created2.json.solution.id;
  const solution = () =>
    call('GET', `/api/solutions/${solutionId}`, { headers: owner.headers }).then((result) =>
      expect(result, 200, 'решение'),
    );
  const draft = await solution();
  check(draft.solution.type === 'customer_bot', `тип решения: ${draft.solution.type}`);
  check(draft.config.knowledge.includes('4 500'), 'знания из черновика модели не сохранились');
  check(draft.cases.length > 0, 'у черновика нет тест-кейсов');
  const slug = draft.solution.bot.slug;

  // 3. Тариф: на пилоте его ставит администратор Ketner (без тарифа бот не запускается).
  const admin = await signup('e2e-admin@example.test');
  expect(
    await call('PUT', `/api/admin/users/${owner.userId}/tier`, {
      headers: admin.headers,
      body: { tier: 'start', note: 'e2e:smoke' },
    }),
    200,
    'тариф владельцу',
  );

  // 4. Проверка на тест-кейсах и запуск.
  expect(
    await call('POST', `/api/solutions/${solutionId}/test-runs`, {
      headers: owner.headers,
      body: { confirm: true },
    }),
    202,
    'проверка на тест-кейсах',
  );
  let lastRun = null;
  await until(async () => {
    const current = await solution();
    lastRun = { run: current.run, readiness: current.readiness };
    if (current.run?.status === 'failed')
      check(false, `проверка упала: ${JSON.stringify(current.run)}`);
    for (const result of current.run?.results ?? []) {
      check(
        !MARKERS.test(result.answer ?? ''),
        `в ответе бота на тест-кейс служебное (рассуждения или метки, #182): «${String(result.answer).slice(0, 200)}»`,
      );
    }
    return current.readiness.ready ? current : null;
  }, 'проверка на тест-кейсах прошла').catch((error) =>
    check(false, `${error.message}\nпоследнее состояние: ${JSON.stringify(lastRun).slice(0, 800)}`),
  );
  expect(
    await call('POST', `/api/solutions/${solutionId}/activate`, { headers: owner.headers }),
    200,
    'запуск бота',
  );

  // 5. Посетитель на странице бота: ответ без рассуждений и меток, с фактом из знаний (#182).
  expect(await call('GET', `/api/b/${slug}`), 200, 'страница бота');
  const visitorId = 'v_e2esmoke000001';
  const sent = expect(
    await call('POST', `/api/b/${slug}/messages`, {
      body: { visitorId, content: 'Сколько стоит стрижка?' },
    }),
    200,
    'сообщение посетителя',
  );
  const reply = sent.message?.content ?? '';
  check(reply.includes('4 500'), `в ответе нет цены из знаний: «${reply}»`);
  check(reply === BOT_TEXT, `ответ клиенту не совпал с текстом модели без меток: «${reply}»`);
  check(!MARKERS.test(reply), `в ответе клиенту служебное (#182): «${reply}»`);
  check(sent.message.offerContact === true, 'метка [[CONTACT]] не превратилась в форму контакта');
  const history = expect(
    await call('GET', `/api/b/${slug}/conversations/${sent.conversationId}?visitorId=${visitorId}`),
    200,
    'история разговора',
  );
  for (const message of history.messages) {
    check(
      !MARKERS.test(message.content ?? ''),
      `в истории разговора служебное: «${message.content}»`,
    );
  }

  // 6. Заявка из формы контакта → у владельца в «Заявках» и письмом.
  const leadName = 'Анна <a href="https://evil.test">';
  expect(
    await call('POST', `/api/b/${slug}/leads`, {
      body: {
        visitorId,
        conversationId: sent.conversationId,
        name: leadName,
        contact: '+7 700 000 00 01',
        question: 'Стрижка в субботу',
      },
    }),
    201,
    'заявка посетителя',
  );
  const leads = expect(
    await call('GET', `/api/solutions/${solutionId}/leads`, { headers: owner.headers }),
    200,
    'заявки владельца',
  );
  check(leads.leads.length === 1, `заявок у владельца: ${leads.leads.length}`);
  check(leads.leads[0].conversationId === sent.conversationId, 'заявка не связана с разговором');
  const mail = await until(
    () =>
      mailsFromLog(mails()).find(
        (item) => item.to === owner.email && item.subject.startsWith('Новая заявка'),
      ),
    'письмо владельцу о заявке',
  );
  check(mail.text.includes('+7 700 000 00 01'), 'в письме владельцу нет контакта клиента');
  check(!/[\r\n]/.test(mail.subject), 'перенос строки в теме письма');
}
