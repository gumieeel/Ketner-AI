# Правовые страницы и что за ними стоит в коде (очередь F)

Страницы: `/privacy`, `/terms`, `/payment-terms`, `/data-deletion`. Тексты на двух языках —
`apps/web/src/features/content/legal.ts`. Английская версия открывается по `?lang=en` и
отрисована заранее (её читают проверки приложений Google и Meta). Меняется смысл — правьте обе
редакции и дату в `LEGAL_UPDATED`. Тест `legal-pages.test.tsx` сверяет структуру ru/en и ключевые
утверждения.

## Адреса для проверок приложений

| Где                                                                           | Что вписать                                |
| ----------------------------------------------------------------------------- | ------------------------------------------ |
| Google Cloud → OAuth consent screen → Privacy policy                          | `https://ketner.org/privacy?lang=en`       |
| Google Cloud → OAuth consent screen → Terms of service                        | `https://ketner.org/terms?lang=en`         |
| Meta → приложение → Settings → Basic → Privacy Policy URL                     | `https://ketner.org/privacy?lang=en`       |
| Meta → Settings → Basic → Terms of Service URL                                | `https://ketner.org/terms?lang=en`         |
| Meta → Settings → Basic → User data deletion → Data deletion instructions URL | `https://ketner.org/data-deletion?lang=en` |

Вход через Facebook Ketner не предлагает, поэтому вместо callback-адреса удаления у Meta указана
страница с инструкцией (Meta принимает любой из двух вариантов).

## Утверждение → код

| Утверждение на странице                                                              | Где в коде                                                                                                             |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| «Удалить разговор» стирает сообщения, заявки и адрес клиента в Telegram/WhatsApp     | `routes/solutions.ts` (удаление разговора); `whatsapp_chats`, `telegram_chats` — `ON DELETE CASCADE`                   |
| Удаление записи стирает имя и контакт                                                | `builder/worker/store.ts` (`DELETE FROM agent_bookings`)                                                               |
| Записи хранятся не дольше 180 дней после визита                                      | `builder/worker/runtime.ts`, `BOOKING_RETENTION_DAYS`                                                                  |
| Отключение номера WhatsApp не удаляет разговоры                                      | `whatsapp-channel/channel-store.ts`, `disconnect` (статус, строка остаётся)                                            |
| Имя профиля WhatsApp не хранится; ответы — только провайдерам без обучения           | docs/WHATSAPP_CHANNEL.md, 9 и 9a; `ai/no-training.ts`                                                                  |
| amoCRM: что уходит, что читается, отключение                                         | docs/N8N_AMOCRM.md, 6 и 7                                                                                              |
| Календарь «Записи Ketner», события без участников                                    | `builder/worker/google.ts` (`sendUpdates=none`, без `attendees`)                                                       |
| Демо-агенты ничего не хранят, IP — только в памяти, бесплатная модель                | `routes/demo.ts`, docs/DEMO_AGENTS.md                                                                                  |
| Удаление аккаунта: что удаляется                                                     | `platform/account-erasure-setup.ts` (реестр) + `UNREGISTERED_ACCOUNT_DATA` (вручную, скрипт поддержки)                 |
| Почта: текст письма 30 дней, разбор 180 дней                                         | `mail/mail-store.ts`, `MAIL_BODY_DAYS`, `MAIL_ROW_DAYS`; `mail/mail-sweep.ts`, `purge` раз в сутки                     |
| Почта: только чтение, «прочитано» не меняется, первые три дня                        | `mail/mailbox.ts` (`EXAMINE`, `BODY.PEEK`, `FIRST_READ_DAYS`)                                                          |
| Почта: «Удалить письма» — запись без отправителя и текста для счёта тарифа           | `mail/mail-store.ts`, `eraseLeftover`, `countTriaged`                                                                  |
| Почта: отключение стирает пароль; аккаунт — ящики, письма и примеры                  | `mail/mail-store.ts`, `disconnect`; `mail/erasure.ts`                                                                  |
| Личный Telegram: личный чат исключается без текста, у своих сообщений — только время | `telegram/business-replies.ts`; `builder/personal-check.ts`                                                            |
| Личный Telegram и почта — только провайдерам без обучения                            | `ai/no-training.ts`: `telegram/business-replies.ts`, `builder/bot-service.ts`, `mail/triage.ts`, `mail/draft-reply.ts` |
| Платёжные записи остаются                                                            | `UNREGISTERED_ACCOUNT_DATA`, строка «Оплата» — не удалять вслепую                                                      |

Новая возможность с данными пользователей или их клиентов: строка в политике (разделы 2, 8, 9),
строка в этой таблице и, если данные остаются у аккаунта, шаг очистки в реестре.

## Решения, которые ждут владельца

- **Тексты для оплаты через Dodo** — черновик и вопросы (возврат за тариф, налоги) в
  docs/PAYMENTS_LEGAL_DRAFT.md. На сайт — в день включения `PAYMENTS=live`, не раньше.

- **Тексты для умений v4** (сделки, учёт, документы, остатки, сотрудники) — черновик, вопросы и чего не
  хватает в коде: docs/SKILLS_LEGAL_DRAFT.md. На сайт — в день включения `SKILLS=on`, не раньше.

- **Срок удаления аккаунта — 30 дней** (страница «Удаление данных», раздел 2). Тот же срок, что
  ответ на запрос о данных в политике (раздел 10) и срок GDPR (ст. 12). Можно сократить.
- **Оператор не назван** (`OPERATOR` в `legal.ts` пуст): GDPR, ст. 13 требует имя и адрес. Проверки
  Google и Meta это обычно не останавливает, но лучше заполнить.
