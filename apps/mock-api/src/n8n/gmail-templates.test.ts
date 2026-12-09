import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Solution } from '../builder/types.js';
import { OWNER, SOLUTION, createN8nTemplatesHarness } from '../testing/n8n-templates.js';
import { GOOGLE_CALENDAR_SCOPE } from './google-oauth.js';
import {
  LEAD_TO_GMAIL_CONFIRMATION,
  loadTemplateDefinition,
  parseGmailOwnerFields,
} from './catalogue.js';
import { DeploymentError } from './deployments.js';
import { SKIP_CODES } from './delivery.js';
import {
  GMAIL_DAILY_LIMIT_PER_AGENT,
  CLIENT_NAME_MAX,
  buildRawMessage,
  clientNameOf,
  recipientOf,
  renderConfirmation,
  startOfDayIn,
} from './gmail-message.js';
import {
  setGmailTemplateForTests,
  setGmailTemplatePilotForTests,
  setTemplateApprovalReadyForTests,
  templateApprovalInMigrations,
} from './google-switch.js';
import { checkTemplate } from './template.js';
import { actionRisk, approvalRequirement } from '../platform/risk.js';
import { MESSAGE_SEND_ACTION } from '../google/delivery-journal.js';

// Gmail открыт только пилоту Gmail (до проверки Google): здесь — всем, пилот проверяет свой тест.
setGmailTemplateForTests(true);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TEMPLATE = 'lead_to_gmail_confirmation';

/** Письмо из `raw`: заголовки и тело, как их прочтёт Gmail. */
function readRaw(raw: string) {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const [head, ...rest] = text.split('\r\n\r\n');
  const headers = head!.split('\r\n');
  const subjectLine = text.match(/^Subject: ((?:.|\r\n )*)$/m)?.[1] ?? '';
  const subject = [...subjectLine.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)]
    .map((match) => Buffer.from(match[1]!, 'base64').toString('utf8'))
    .join('');
  const body = Buffer.from(rest.join('\r\n\r\n').replace(/\r\n/g, ''), 'base64').toString('utf8');
  return { headers, subject, body };
}

async function rejects(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DeploymentError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

const letterInput = {
  variant: 'short',
  signature: 'Студия\n«Ромашка»',
  language: 'ru',
  clientName: '',
  agentName: 'Помощник студии',
} as const;

async function ready() {
  const h = createN8nTemplatesHarness();
  await h.connectGoogle();
  const deployment = await h.enableGmail();
  return { h, deployment };
}

describe('Письмо Gmail: адрес, текст, RFC 2822', () => {
  it('адрес: только контакт целиком одним адресом, в нижнем регистре', () => {
    assert.equal(recipientOf('  Anna.Petrova+lead@Example.COM '), 'anna.petrova+lead@example.com');
    for (const bad of [
      '+7 900 000-00-00',
      'anna@example',
      'anna@@example.com',
      'anna@example.com, boss@example.com',
      'Anna <anna@example.com>',
      'anna@example.com\r\nBcc: x@example.com',
      'an na@example.com',
      '.anna@example.com',
      'anna..p@example.com',
      'anna@-example.com',
      '',
    ]) {
      assert.equal(recipientOf(bad), null, bad);
    }
  });

  it('имя клиента: только похожее на имя, иначе приветствие без имени', () => {
    for (const [input, name] of [
      ['Анна', 'Анна'],
      ['  Анна  ', 'Анна'],
      ['Мария Иванова', 'Мария Иванова'],
      ['Мария  Иванова', 'Мария Иванова'],
      ['Анна-Мария', 'Анна-Мария'],
      ['Jean-Luc', 'Jean-Luc'],
      ["O'Brien", "O'Brien"],
      ['д’Артаньян', 'д’Артаньян'],
      ['Ёлка Йошкина', 'Ёлка Йошкина'],
      ['Zoë', 'Zoë'],
      // «й» из двух кодовых точек (и + знак) — после NFC одна буква.
      ['Андрей'.normalize('NFD'), 'Андрей'],
      ['А'.repeat(CLIENT_NAME_MAX), 'А'.repeat(CLIENT_NAME_MAX)],
    ] as const) {
      assert.equal(clientNameOf(input), name, input);
    }
    for (const input of [
      '',
      '   ',
      'А'.repeat(CLIENT_NAME_MAX + 1),
      'Купите окна недорого звоните прямо сейчас',
      'Анна 2',
      'Анна１',
      'anna@example.com',
      'Анна @anna',
      'https://spam.example',
      'spam.example',
      'www.spam.example',
      'Анна http://x',
      'Анна, скидки',
      'Анна!',
      'Анна\r\nBcc: x@example.com',
      'Анна\tИванова',
      'Анна <a href=x>',
      'Анна/Иванова',
      'Анна--Мария',
      '-Анна',
      "Анна'",
      'Анна 😀',
    ]) {
      assert.equal(clientNameOf(input), null, input);
    }
  });

  it('текст: имя, агент и подпись — в одну строку; без имени — просто приветствие', () => {
    const letter = renderConfirmation({
      variant: 'short',
      signature: 'Студия\n«Ромашка»',
      language: 'ru',
      clientName: ' Анна ',
      agentName: 'Помощник студии',
    });
    assert.equal(letter.subject, 'Помощник студии: мы получили вашу заявку');
    assert.equal(
      letter.body,
      'Здравствуйте, Анна!\n\nМы получили вашу заявку и скоро свяжемся с вами.\n\nСтудия «Ромашка»',
    );
    // Ссылка или реклама вместо имени — приветствие без имени, остальной текст тот же.
    for (const clientName of ['Анна\r\nBcc: x@example.com', 'Скидки тут: https://spam.example']) {
      assert.equal(
        renderConfirmation({ ...letterInput, clientName }).body,
        'Здравствуйте!\n\nМы получили вашу заявку и скоро свяжемся с вами.\n\nСтудия «Ромашка»',
      );
    }
    const enSpam = renderConfirmation({
      ...letterInput,
      language: 'en',
      clientName: 'Cheap loans at bit.ly/x',
    });
    assert.match(enSpam.body, /^Hello!\n/);
    const en = renderConfirmation({
      variant: 'detailed',
      signature: '',
      language: 'en',
      clientName: '',
      agentName: 'Studio',
    });
    assert.match(en.body, /^Hello!\n\nThank you for contacting us\./);
    assert.ok(en.body.endsWith('\n\nStudio'), 'без подписи — название агента');
  });

  it('raw: ровно пять заголовков, без From; тема и тело декодируются; лишний заголовок не добавить', () => {
    const letter = renderConfirmation({
      variant: 'detailed',
      signature: 'Подпись',
      language: 'ru',
      clientName: 'Анна\nBcc: spy@example.com',
      agentName: 'Очень длинное название агента, чтобы тема заняла несколько слов RFC 2047',
    });
    const raw = buildRawMessage('anna@example.com', letter);
    assert.match(raw, /^[A-Za-z0-9_-]+$/, 'base64url без заполнения');
    const read = readRaw(raw);
    assert.deepEqual(
      read.headers.map((line) => line.split(':')[0]).filter((name) => !name.startsWith(' ')),
      ['To', 'Subject', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding'],
    );
    assert.equal(read.headers[0], 'To: anna@example.com');
    assert.equal(read.subject, letter.subject);
    assert.equal(read.body, letter.body.replace(/\n/g, '\r\n'));
    assert.ok(
      !/^Bcc:/im.test(Buffer.from(raw, 'base64url').toString('utf8').split('\r\n\r\n')[0]!),
    );
    assert.throws(() => buildRawMessage('anna@example.com\r\nBcc: x@example.com', letter));
  });

  it('сутки владельца: полночь по его поясу; без пояса или с неверным — UTC', () => {
    const now = Date.parse('2026-12-08T22:30:00Z'); // в Москве уже 01:30 9 декабря
    assert.equal(startOfDayIn('Europe/Moscow', now), Date.parse('2026-12-08T21:00:00Z'));
    assert.equal(startOfDayIn('America/New_York', now), Date.parse('2026-12-08T05:00:00Z'));
    assert.equal(startOfDayIn(null, now), Date.parse('2026-12-08T00:00:00Z'));
    assert.equal(startOfDayIn('Mars/Base', now), Date.parse('2026-12-08T00:00:00Z'));
  });

  it('поля владельца по схеме; процесс n8n проходит проверку; message.send требует одобрения', () => {
    assert.deepEqual(parseGmailOwnerFields(undefined), { variant: 'short', signature: '' });
    assert.deepEqual(parseGmailOwnerFields({ variant: 'detailed', signature: ' А\nБ ' }), {
      variant: 'detailed',
      signature: 'А Б',
    });
    assert.throws(() => parseGmailOwnerFields({ variant: 'long' }));
    assert.throws(() => parseGmailOwnerFields({ variant: 'short', to: 'x@example.com' }));
    assert.throws(() => parseGmailOwnerFields({ signature: 5 }));
    assert.deepEqual(
      checkTemplate(loadTemplateDefinition(LEAD_TO_GMAIL_CONFIRMATION), LEAD_TO_GMAIL_CONFIRMATION),
      [],
    );
    assert.equal(LEAD_TO_GMAIL_CONFIRMATION.action, 'message.send');
    assert.equal(actionRisk('message.send'), 'medium');
    assert.notEqual(approvalRequirement('message.send'), 'none');
  });
});

describe('Шаблон Gmail: включение', () => {
  afterEach(() => setTemplateApprovalReadyForTests(null));

  it('0019 в списке миграций — шаблон открыт; без неё — не включается', async () => {
    assert.equal(templateApprovalInMigrations(), true);
    setTemplateApprovalReadyForTests(false);
    const h = createN8nTemplatesHarness();
    await h.connectGoogle();
    await rejects(h.enableGmail(), 'approval_unavailable');
  });

  it('не в пилоте Gmail — ни показа письма, ни включения, ни отправки; Календарь работает', async (t) => {
    setTemplateApprovalReadyForTests(true);
    const { h, deployment } = await ready();
    setGmailTemplateForTests(null);
    setGmailTemplatePilotForTests(['someone-else']);
    t.after(() => {
      setGmailTemplateForTests(true);
      setGmailTemplatePilotForTests(null);
    });
    await rejects(h.service.gmailPreview(OWNER, SOLUTION, undefined, 'ru'), 'approval_unavailable');
    await rejects(h.enableGmail(), 'approval_unavailable');
    const lead = await h.lead({ contact: 'anna@example.com' });
    assert.equal(h.n8n.runs.length, 0);
    assert.equal(await h.latest(deployment.id, lead.id), null);
    assert.equal((await h.enableCalendar()).status, 'active');
    // Пилот Gmail — снова можно.
    setGmailTemplatePilotForTests([OWNER]);
    assert.equal((await h.enableGmail()).id, deployment.id);
  });

  it('Gmail не разрешён в согласии — scope_missing; Календарь при этом работает', async () => {
    setTemplateApprovalReadyForTests(true);
    const h = createN8nTemplatesHarness();
    h.google.grant.scope = `openid email ${GOOGLE_CALENDAR_SCOPE}`;
    await h.connectGoogle();
    await rejects(h.enableGmail(), 'scope_missing');
    assert.equal((await h.enableCalendar()).status, 'active');
  });

  it('одобрение — текст, который видел владелец; другой текст — preview_changed', async () => {
    setTemplateApprovalReadyForTests(true);
    const h = createN8nTemplatesHarness();
    await h.connectGoogle();
    const fields = { variant: 'short', signature: 'Студия' };
    const preview = await h.service.gmailPreview(OWNER, SOLUTION, fields, 'ru');
    assert.match(preview.text, /^Помощник студии: мы получили вашу заявку\n\nЗдравствуйте, Анна!/);
    await rejects(
      h.service.enable(
        OWNER,
        SOLUTION,
        TEMPLATE,
        { ...fields, variant: 'detailed' },
        {
          language: 'ru',
          approvedText: preview.text,
        },
      ),
      'preview_changed',
    );
    await rejects(
      h.service.enable(OWNER, SOLUTION, TEMPLATE, fields, { language: 'ru' }),
      'preview_changed',
    );
    const deployment = await h.service.enable(OWNER, SOLUTION, TEMPLATE, fields, {
      language: 'ru',
      approvedText: preview.text,
    });
    assert.equal(deployment.status, 'active');
    assert.equal(deployment.fields.approvedAt, new Date(h.now()).toISOString());
    await rejects(h.service.gmailPreview(OWNER, 'sol-2', fields, 'ru'), 'solution_not_found');
  });
});

describe('Шаблон Gmail: отправка и ограничения', () => {
  beforeEach(() => setTemplateApprovalReadyForTests(true));
  afterEach(() => setTemplateApprovalReadyForTests(null));

  it('заявка с почтой: письмо через n8n, в журнале message.send с одобрением шаблона', async () => {
    const { h, deployment } = await ready();
    const lead = await h.lead({ contact: 'Anna@Example.com' });
    assert.equal(h.n8n.runs.length, 1);
    const payload = h.n8n.runs[0]!.payload as { leadId: string; raw: string };
    assert.deepEqual(Object.keys(payload).sort(), ['leadId', 'raw']);
    const read = readRaw(payload.raw);
    assert.equal(read.headers[0], 'To: anna@example.com');
    assert.equal(read.subject, 'Помощник студии: мы получили вашу заявку');
    assert.match(read.body, /^Здравствуйте, Анна!/);
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    assert.equal(effect?.action, MESSAGE_SEND_ACTION);
    const execution = h.journal.executions.get(`n8n:${deployment.id}:${lead.id}`);
    assert.equal(execution?.authorizedBy, `template_approval:${deployment.id}`);
    const states = await h.delivery.states(OWNER, [lead.id], 'google');
    assert.deepEqual(states[lead.id], [
      { deploymentId: deployment.id, templateId: TEMPLATE, state: 'sent', code: null, url: null },
    ]);
  });

  it('реклама в поле имени: письмо уходит без имени, ссылки в нём нет', async () => {
    const { h } = await ready();
    await h.lead({ name: 'Займы без отказа https://spam.example', contact: 'a@example.com' });
    await h.lead({ name: 'Скидка 50% звоните', contact: 'b@example.com' });
    await h.lead({ name: 'Ольга', contact: 'c@example.com' });
    const bodies = h.n8n.runs.map((run) => readRaw((run.payload as { raw: string }).raw).body);
    assert.equal(bodies.length, 3);
    assert.match(bodies[0]!, /^Здравствуйте!\r\n/);
    assert.match(bodies[1]!, /^Здравствуйте!\r\n/);
    assert.match(bodies[2]!, /^Здравствуйте, Ольга!\r\n/);
    for (const body of bodies) {
      assert.ok(!/spam|https?:|50%|звоните/i.test(body), body);
    }
  });

  it('нет почты в контакте или заявка до одобрения — письма нет, отметка «пропущено»', async () => {
    const { h, deployment } = await ready();
    const phone = await h.lead({ contact: '+7 900 000-00-00' });
    assert.equal(h.n8n.runs.length, 0);
    assert.equal((await h.latest(deployment.id, phone.id))?.resultMeta.code, 'no_email');

    const early = await h.lead({ contact: 'early@example.com', createdAt: '2026-12-01T00:00:00Z' });
    assert.equal(h.n8n.runs.length, 0);
    assert.equal((await h.latest(deployment.id, early.id))?.resultMeta.code, 'before_approval');

    const states = await h.delivery.states(OWNER, [phone.id, early.id], 'google');
    assert.equal(states[phone.id]![0]!.state, 'skipped');
    assert.equal(states[early.id]![0]!.state, 'skipped');
    assert.equal(await h.delivery.pending(OWNER, 'google'), 0, 'пропущенные не дописываются');
    assert.equal(await h.delivery.backfill(OWNER, 'google'), 0);
    assert.ok(SKIP_CODES.has('no_email'));
  });

  it('один адрес — одно письмо у агента за 24 часа; у другого агента — своё', async () => {
    const { h, deployment } = await ready();
    h.solutions.set('sol-3', { id: 'sol-3', ownerId: OWNER, name: 'Второй агент' } as Solution);
    const other = await h.enableGmail(undefined, 'sol-3');
    await h.lead({ contact: 'anna@example.com' });
    h.advance(HOUR);
    const second = await h.lead({ contact: ' ANNA@example.com' });
    assert.equal(h.n8n.runs.length, 1);
    assert.equal((await h.latest(deployment.id, second.id))?.resultMeta.code, 'recipient_recent');

    // «Отправить ещё раз» владельцем — те же проверки.
    assert.equal(await h.delivery.retryLead(OWNER, deployment.id, second.id), 'retrying');
    assert.equal(h.n8n.runs.length, 1);
    assert.equal((await h.latest(deployment.id, second.id))?.resultMeta.code, 'recipient_recent');

    const atOther = await h.lead({ contact: 'anna@example.com', solutionId: 'sol-3' });
    assert.equal(h.n8n.runs.length, 2);
    assert.equal((await h.latest(other.id, atOther.id))?.status, 'committed');

    h.advance(DAY - HOUR);
    const later = await h.lead({ contact: 'anna@example.com' });
    assert.equal(h.n8n.runs.length, 3);
    assert.equal((await h.latest(deployment.id, later.id))?.status, 'committed');
  });

  it('30 писем у агента за сутки: 31-е пропускается, уведомление одно; завтра — снова', async () => {
    const { h, deployment } = await ready();
    h.setTimeZone('Europe/Moscow');
    for (let i = 0; i < GMAIL_DAILY_LIMIT_PER_AGENT; i += 1) {
      await h.lead({ contact: `client${i}@example.com` });
    }
    assert.equal(h.n8n.runs.length, GMAIL_DAILY_LIMIT_PER_AGENT);
    const over = await h.lead({ contact: 'late@example.com' });
    const again = await h.lead({ contact: 'later@example.com' });
    assert.equal(h.n8n.runs.length, GMAIL_DAILY_LIMIT_PER_AGENT);
    assert.equal((await h.latest(deployment.id, over.id))?.resultMeta.code, 'daily_limit');
    assert.equal((await h.latest(deployment.id, again.id))?.resultMeta.code, 'daily_limit');
    assert.deepEqual(h.notices, [{ userId: OWNER, notice: 'daily_limit', provider: 'google' }]);
    assert.equal(h.deployments.get(deployment.id)?.lastErrorCode, 'daily_limit');
    assert.equal(h.deployments.get(deployment.id)?.status, 'active', 'шаблон не ломается');

    // Стенд начинается в 10:00 UTC = 13:00 в Москве: до следующих суток — 11 часов.
    h.advance(11 * HOUR);
    const tomorrow = await h.lead({ contact: 'tomorrow@example.com' });
    assert.equal(h.n8n.runs.length, GMAIL_DAILY_LIMIT_PER_AGENT + 1);
    assert.equal((await h.latest(deployment.id, tomorrow.id))?.status, 'committed');
  });

  it('неясный исход: без сверки и автоповтора; «Отправить ещё раз» — решение владельца', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'unknown', reason: 'timeout' });
    const lead = await h.lead({ contact: 'anna@example.com' });
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'unknown');
    assert.equal((await h.delivery.states(OWNER, [lead.id]))[lead.id]![0]!.state, 'unknown');
    h.advance(HOUR);
    await h.delivery.sweep();
    assert.equal(h.n8n.runs.length, 1, 'обход письмо не повторяет и не сверяет');
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'unknown');

    assert.equal(await h.delivery.retryLead(OWNER, deployment.id, lead.id), 'retrying');
    assert.equal(h.n8n.runs.length, 2);
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    assert.equal(effect?.attempts, 2);
  });

  it('Gmail отклонил письмо или 5xx — без автоповтора; 403 без лимита — подключить снова', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'validation', status: 400 });
    const rejected = await h.lead({ contact: 'a@example.com' });
    h.n8n.outcomes.push({ kind: 'failed', code: 'provider_5xx', status: 503 });
    const down = await h.lead({ contact: 'b@example.com' });
    assert.equal(
      (await h.latest(deployment.id, rejected.id))?.resultMeta.code,
      'provider_rejected',
    );
    assert.equal((await h.latest(deployment.id, down.id))?.resultMeta.code, 'provider_5xx');
    h.advance(HOUR);
    await h.delivery.sweep();
    assert.equal(h.n8n.runs.length, 2);

    h.n8n.outcomes.push({
      kind: 'failed',
      code: 'auth',
      status: 403,
      reason: 'insufficientPermissions',
    });
    await h.lead({ contact: 'c@example.com' });
    const connection = h.connections.activeOf(OWNER, 'google');
    assert.equal(connection?.status, 'reconnect_required');
    assert.deepEqual(h.notices.at(-1), {
      userId: OWNER,
      notice: 'reconnect_required',
      provider: 'google',
    });
  });

  it('без 0019 письма не уходят, даже если шаблон уже включён', async () => {
    const { h, deployment } = await ready();
    setTemplateApprovalReadyForTests(false);
    const lead = await h.lead({ contact: 'anna@example.com' });
    assert.equal(h.n8n.runs.length, 0);
    assert.equal(await h.latest(deployment.id, lead.id), null);
    assert.equal(await h.delivery.retryLead(OWNER, deployment.id, lead.id), 'not_found');
  });
});
