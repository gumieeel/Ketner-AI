# Проверка приложения Google: Календарь и Gmail (линия B)

Подготовка к проверке приложения Google (OAuth app verification) для шаблонов 4–5 из
[N8N_TEMPLATES.md](N8N_TEMPLATES.md), раздел 6.2:

- «Заявка → событие „связаться“ в Google Календаре»;
- «Подтверждение клиенту из Gmail владельца».

Документ описывает, что требует Google, что уже есть у Ketner и чего не хватает, какие тексты
вставить в форму и как записать демо-видео. **Подаёт владелец.** Код и PR — команда.

Составлено 06.12.2026 по справке Google на эту дату (источники — раздел 9). **Решения владельца
(06.12.2026):** разрешение Календаря — `calendar.app.created` (свой календарь «Заявки Ketner»);
проект — тот же project-ketner-english с отдельным клиентом; контакт разработчика —
ketner.support@gmail.com (раздел 8). **08.12.2026** консоль отнесла `calendar.app.created` к
**Non-sensitive**, `gmail.send` — к **Sensitive**: проверка Google нужна только для Gmail. Названия разделов
консоли — как в [STAGE_F_SHEETS.md](STAGE_F_SHEETS.md), раздел 9: Google Auth Platform → Branding,
Audience, Data access, Clients, Verification Center.

## 0. Коротко

- **Проверка Google нужна только для `gmail.send`** — оно чувствительное (Sensitive).
  `calendar.app.created` консоль отнесла к **Non-sensitive** (08.12.2026): шаблону Календаря проверка
  не нужна, в подаче его нет. Ограниченных (restricted) разрешений нет, поэтому **платная проверка
  безопасности (CASA) не нужна**. Нужны: проверенный бренд (у Ketner уже есть), обоснование
  `gmail.send` и демо-видео.
- **До проверки Gmail** экран согласия Ketner Google Templates показывает «Google hasn’t verified
  this app», а новых пользователей с этим согласием — не больше 100. Для пилота это нормально
  (раздел 7).
- Срок проверки Google — **до 10 рабочих дней** после полной подачи. Плюс переписка, если Google
  попросит поправить.
- **Подать сейчас нельзя.** В видео нужен настоящий поток в продукте: экран согласия с этими
  разрешениями и работа каждого из них. Порядок — раздел 3:
  1. Пункты политики о Календаре и Gmail и английский адрес политики (шаг 7a).
  2. Минимальное подключение Google Календаря и Gmail в кабинете, только для пилотного аккаунта
     (шаг 7b).
  3. Видео (шаг 7c).
  4. Подача.
- **Решено владельцем** (раздел 2):
  1. Разрешение Календаря — `calendar.app.created`, а не `calendar.events`: самое узкое, Google
     проверяет именно узость.
  2. Проект — тот же **project-ketner-english**, где работает Таблица, с отдельным клиентом.
- Английские адреса правовых страниц (шаг 7a): `https://ketner.org/privacy?lang=en`,
  `https://ketner.org/terms?lang=en`.

## 1. Что требует Google и что есть у Ketner

| Требование Google                                                                                                                                                                   | У Ketner сейчас                                                                                                                    | Что сделать                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Проверенный бренд: название, логотип, главная, политика, условия, авторизованный домен в Search Console                                                                             | project-ketner-english: бренд проверен (главная `https://ketner.org`, `/privacy`, `/terms`, домен `ketner.org`; STAGE_F_SHEETS, 9) | Ничего. Бренд не менять во время проверки: Google не даёт править бренд, пока она идёт          |
| Приложение в статусе **In production**: приложения в статусе Testing на проверку не подаются                                                                                        | In production                                                                                                                      | Ничего                                                                                          |
| Главная описывает продукт (а не только вход) и ссылается на ту же политику, что указана на экране согласия                                                                          | Главная ketner.org описывает продукт, в подвале есть «Политика конфиденциальности»                                                 | Перед подачей открыть ketner.org в окне без входа и проверить ссылку                            |
| Политика на том же домене говорит, как приложение получает, использует, хранит и передаёт данные Google; соответствует Limited Use                                                  | Пункт о Google Таблицах и Limited Use есть (#60); о Календаре и Gmail — шаг 7a                                                     | **Шаг 7a**: пункты о Календаре и Gmail (RU и EN), раздел 3                                      |
| Проверяющий читает по-английски                                                                                                                                                     | Сайт открывается по-русски; английский — переключателем. Шаг 7a: `?lang=en` открывает страницу сразу по-английски, с сервера       | Владелец: английские адреса в Branding до подачи — раздел 6                                     |
| Самые узкие разрешения; ничего «на будущее»                                                                                                                                         | Решено: `calendar.app.created`                                                                                                     | Ничего                                                                                          |
| Обоснование каждого чувствительного разрешения и почему не подходит более узкое                                                                                                     | —                                                                                                                                  | Тексты — раздел 4                                                                               |
| Демо-видео на английском: весь поток с экраном согласия (название приложения, client ID в адресной строке, точный список разрешений) и работа каждого разрешения; YouTube, Unlisted | —                                                                                                                                  | Шаг 7b (код) и сценарий — раздел 5                                                              |
| Действующий контакт разработчика: на его почту Google пишет о проверке                                                                                                              | ketner.support@gmail.com (решение владельца)                                                                                       | Проверить в Branding → Developer contact information; читать её каждый день, пока идёт проверка |

Чего не требуется: проверки безопасности (CASA) — она только для ограниченных разрешений;
повторной проверки бренда.

## 2. Решения до шага 7b (приняты 06.12.2026)

### 2.1. Разрешение Календаря

Шаблон 4 создаёт у владельца одно событие на заявку: «связаться с Анной», через N рабочих часов,
без участников (N8N_TEMPLATES, 5). Ketner ничего не читает из календаря, кроме своих событий для
сверки (поиск по `privateExtendedProperty` с id заявки, N8N_TEMPLATES, 4.4). Google требует
просить самое узкое разрешение и объяснить, почему не подходит более узкое, — иначе отказ или
предложение заменить разрешение.

| Вариант                                     | Что разрешает (по справке Google)                                                             | Что меняется в шаблоне                                                                                                                                                     | Оценка                                                                                                                                                              |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `calendar.events` (так в проекте документа) | смотреть и менять события во **всех** календарях пользователя                                 | Выбор календаря из списка требует ещё и списка календарей (`calendar.calendarlist.readonly`) — второе разрешение                                                           | Шире всего. Обосновать «почему не уже» трудно: мы не читаем чужие события                                                                                           |
| `calendar.events.owned`                     | смотреть, создавать, менять и удалять события в календарях, **которыми пользователь владеет** | Событие — в основном календаре владельца (`primary`), без выбора из списка                                                                                                 | Уже, но всё ещё весь основной календарь                                                                                                                             |
| **`calendar.app.created`** (предлагаю)      | создавать **дополнительные календари** и управлять событиями **только в них**                 | Ketner создаёт у владельца календарь «Заявки Ketner» и пишет только в него. Владелец видит его рядом со своим, включает уведомления, при желании делится им с сотрудниками | Самое узкое: Ketner не видит личных событий. Похоже на Таблицу: `drive.file` и таблица «Заявки Ketner», которую создаёт Ketner. Сверка по id заявки работает так же |

**Решено: `calendar.app.created`** (владелец, 06.12.2026): Ketner создаёт у владельца календарь
«Заявки Ketner» и пишет только в него. Запасные варианты на случай, если Google откажет или
владелец передумает: событие в основном календаре — `calendar.events.owned` (обоснование 4.2);
`calendar.events` — только если нужен выбор любого календаря, и тогда понадобится ещё одно
разрешение на список календарей.

**Проверено в консоли** (08.12.2026, Data access → Add or remove scopes): `calendar.app.created` —
в группе **Non-sensitive**. Шаблону 4 проверка не нужна вовсе, проверка — только для `gmail.send`.

Строка 4 в таблице 6.2 N8N_TEMPLATES поправлена: разрешение `calendar.app.created`, поле —
календарь «Заявки Ketner», который создаёт Ketner.

### 2.2. `gmail.send`

Узче нет: это разрешение только на отправку. Ketner не читает почту, черновики и метки. Справка
Gmail прямо советует `gmail.send` приложениям, которые только отправляют. Адрес отправителя для
кабинета — из `email` (не чувствительное, уже есть для входа).

### 2.3. Проект и клиент

Проверка идёт **по проекту** (экран согласия), а не по клиенту.

- **Решено: project-ketner-english** (владелец, 06.12.2026). Бренд уже проверен, домен и ссылки на
  месте.
- По справке Google, рабочее приложение не задевает, пока оно просит только уже одобренные
  разрешения. Таблица просит только `openid email drive.file`. Код Таблицы это проверяет
  (STAGE_F_SHEETS, 3) и не попросит лишнего.
- Пока проверки нет, экран «приложение не проверено» и лимит в 100 новых пользователей
  касаются только запросов с `gmail.send` — его просит отдельное согласие «Allow Gmail» (с
  09.12.2026, N8N_GOOGLE_TEMPLATES, 1.4). Это согласие доступно только пилоту Gmail. Подключение
  Google для Календаря просит только `calendar.app.created` и предупреждения не показывает. Таблицу
  это не задевает: она просит только `openid email drive.file`.
- Клиент: отдельный «Ketner Google Templates» в том же проекте (как и предлагал N8N_TEMPLATES, 10) — свой адрес возврата и секрет, отзыв не задевает Таблицу.
- Один аккаунт Google — одно место в тарифе: так уже считается (`alreadyConnected`,
  N8N_TEMPLATES, 5), от клиента не зависит.
- Отдельный **проект** нужен, только если владелец не хочет рисковать брендом
  project-ketner-english. Тогда новый бренд и повторная проверка домена — дольше на 2–3 дня.

**Проверить на шаге 7b** на пилотном аккаунте: после добавления разрешений в Data access экран
согласия Таблицы не изменился и предупреждения «не проверено» на нём нет.

## 3. Порядок работ

| Шаг | Что                                                                                                                                                                                                                                                                                                                                                          | Кто                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| 7a  | PR: политика (RU и EN). Пункты о Google Календаре и Gmail в §2, 7, 8, 9 по N8N_TEMPLATES, 7. Ссылка на Google API Services User Data Policy. Фраза «данные из API Google не используются для обучения моделей ИИ». Английский адрес политики и условий (`?lang=en` или `/en/privacy`), который открывается по-английски без переключателя                    | код; ревью                    |
| —   | Владелец: в Branding заменить ссылки на политику и условия английскими адресами **до** подачи (во время проверки бренд не меняется)                                                                                                                                                                                                                          | **владелец**                  |
| 7b  | Минимальное подключение за переключателем, только пилот. Клиент «Ketner Google Templates», согласие с выбранными разрешениями. Карточки «Google Календарь» и «Подтверждение клиенту» в разделе «Заявки» с английскими текстами. Работа каждого разрешения: событие на заявку; письмо клиенту с показом текста перед включением. Отключение с отзывом доступа | код; ревью                    |
| —   | Владелец: в Data access добавить выбранные разрешения; создать клиент; переменные в Render                                                                                                                                                                                                                                                                   | **владелец**                  |
| 7c  | Видео по сценарию раздела 5 на пилотном аккаунте; YouTube, Unlisted                                                                                                                                                                                                                                                                                          | **владелец** (сценарий — мой) |
| 7d  | Подача (раздел 6); ответы на письма Google                                                                                                                                                                                                                                                                                                                   | **владелец**                  |
| 8   | Gmail для всех — после одобрения (Календарь открыт 09.12.2026)                                                                                                                                                                                                                                                                                               | код; ревью                    |

Шаги 7a и 7b не зависят друг от друга. 7b требует решения 2.1.

## 4. Обоснования разрешений (вставить в форму по-английски)

Форма: Verification Center → Data access → для каждого чувствительного разрешения (у Ketner — только
`gmail.send`, 4.3) «How will the scopes be used?» и «Why are narrower scopes insufficient?». К каждому можно приложить до трёх ссылок на справку
продукта (например, `https://ketner.org/faq`).

### 4.1. `https://www.googleapis.com/auth/calendar.app.created` (не подаётся: Non-sensitive)

Консоль отнесла разрешение к Non-sensitive (08.12.2026): обоснование в форме для него не нужно.
Текст остаётся на случай, если Google спросит в переписке.

> Ketner AI builds AI agents that answer a small business’s customers on the business’s website and
> in Telegram. When a customer leaves a request (name, contact, question), the business owner can
> turn on “Request → Google Calendar” for that agent. Ketner then creates a secondary calendar named
> “Ketner requests” in the owner’s Google account and adds one event per request to that calendar
> only: “Contact Anna — +1 555 0100”, at the time the owner chose (for example, two hours
> after the request), with the question and a link to the request in the Ketner dashboard. Events
> have no attendees, and nothing is sent to the customer. Ketner reads only its own events in that
> calendar, to check by request ID that an event was created after a network failure, so a request
> is never added twice. Ketner never reads or changes the owner’s other calendars or events. The
> owner can turn the feature off or disconnect Google at any time in the dashboard; disconnecting
> revokes the token.
>
> Narrower scopes: calendar.app.created is the narrowest scope that lets the app create events. The
> read-only scopes cannot create events, and calendar.events.owned and calendar.events would give
> access to the owner’s personal events, which the feature does not need.

### 4.2. `https://www.googleapis.com/auth/calendar.events.owned` (запасной вариант, не подаётся)

Тот же первый абзац, но событие создаётся «in the owner’s primary calendar», а Ketner читает только
свои события по id заявки (`privateExtendedProperty`). Второй абзац:

> Narrower scopes: the feature must add the event to the owner’s primary calendar, where the owner
> already gets reminders, so calendar.app.created (secondary calendars only) does not meet the
> owner’s need. Read-only scopes cannot create events. We do not request calendar.events, because we
> never access calendars the owner does not own.

### 4.3. `https://www.googleapis.com/auth/gmail.send`

> When a customer leaves a request with an email address, the business owner can turn on “Request
> confirmation from your Gmail” for that agent. Ketner then sends one confirmation email to that
> customer from the owner’s own Gmail address, so the customer gets the reply from the business they
> contacted and can answer it directly. The owner sees and approves the exact email text and
> signature before turning the feature on; the text can only be changed by the owner. Ketner sends
> at most one email per request and only to the address the customer entered. Because that address
> is typed by a website visitor, Ketner limits sending to protect recipients and the owner’s
> account: at most one confirmation to the same address per agent in 24 hours, and at most 30
> confirmations per agent per day; further requests get no email, and the owner is notified once.
> Requests themselves are rate-limited per visitor before any email is considered. Ketner does not read,
> search, label or delete any email, and does not use Gmail data for advertising or to train AI
> models. The owner can turn the feature off or disconnect Google at any time; disconnecting revokes
> the token.
>
> Narrower scopes: gmail.send is the narrowest Gmail scope that allows sending; it grants no read
> access. Google recommends it for apps that only send email. Using Ketner’s own mail service would
> not meet the need: the customer must receive the confirmation from, and be able to reply to, the
> business’s own address.

Тексты должны совпадать с тем, что сделано в шаге 7b. Если что-то в коде будет иначе
(длительность события, число писем), я поправлю их до подачи.

## 5. Сценарий демо-видео

**Требования Google:**

- английский язык;
- весь поток в том же приложении, что подаётся на проверку;
- **полный** экран согласия: название приложения, точный список запрашиваемых разрешений, язык в
  левом нижнем углу — English;
- **client ID в адресной строке** на экране согласия;
- работа каждого разрешения в продукте;
- YouTube, видимость **Unlisted** (доступ по ссылке).

**Перед записью:**

- Пилотный аккаунт Ketner. В кабинете язык **English** (переключатель языка).
- Отдельный тестовый аккаунт Google владельца, без личной почты и событий в кадре.
- Тестовая почта «клиента» (любой другой ящик).
- Браузер без расширений и закладок. Масштаб 110–125%, чтобы адресная строка читалась.
- Запись экрана 1080p. Голос не обязателен: достаточно субтитров или подписей в кадре
  (тексты ниже).
- Длительность — 3–6 минут.

| #   | Что в кадре                                                                                                                                                                                                                    | Подпись / голос (EN)                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | ketner.org, главная; прокрутить до подвала, открыть `https://ketner.org/privacy?lang=en`, показать пункты о Google Calendar и Gmail                                                                                            | “This is Ketner AI. Small businesses build AI agents that answer their customers. Our privacy policy explains how we use Google Calendar and Gmail data.” |
| 2   | Вход в кабинет → агент → раздел Requests: карточки Google Calendar и Gmail confirmation                                                                                                                                        | “In the agent’s Requests section the owner can send new requests to Google Calendar and send a confirmation to the customer from their Gmail.”            |
| 3   | «Connect Google» → экран выбора аккаунта Google → **экран согласия**. Остановиться на 3–5 секунд. Навести на название приложения. Приблизить адресную строку с `client_id=…`. Показать список разрешений; язык внизу — English | “The OAuth consent screen shows the app name, Ketner AI, and our OAuth client ID in the address bar. We request only these scopes: [names on screen].”    |
| 4   | Разрешить → возврат в кабинет: «Google connected (owner@…)»                                                                                                                                                                    | “After consent the owner returns to Ketner.”                                                                                                              |
| 5   | Календарь (необязательный кадр: разрешение Non-sensitive): включить «Request → Google Calendar», выбрать «2 h». Показать, что в Google Calendar появился календарь «Ketner requests»                                           | “Ketner creates a separate calendar, Ketner requests, and will only add events there.”                                                                    |
| 6   | Gmail: включить «Confirmation to the customer» → показать текст и подпись письма, «Turn on»                                                                                                                                    | “The owner sees and approves the exact email text before turning it on.”                                                                                  |
| 7   | Во втором окне — публичная страница агента: оставить заявку с именем, тестовой почтой клиента и вопросом                                                                                                                       | “A customer leaves a request on the agent’s page.”                                                                                                        |
| 8   | Кабинет → Requests: у заявки отметки «in Google Calendar» и «confirmation sent»                                                                                                                                                | “Ketner adds the request to the calendar and sends one confirmation.”                                                                                     |
| 9   | Необязательно: Google Calendar владельца, событие «Contact …» в календаре «Ketner requests», открыть — вопрос и ссылка на заявку, без участников                                                                               | “This is the event created with the Calendar scope. It has no attendees.”                                                                                 |
| 10  | Ящик клиента: письмо от адреса владельца с утверждённым текстом; у владельца в Gmail → Sent — то же письмо                                                                                                                     | “This is the confirmation sent with the gmail.send scope, from the owner’s own address. Ketner does not read the mailbox.”                                |
| 11  | Кабинет: «Disconnect Google» → подтверждение → «Google disconnected»; затем myaccount.google.com → Security → Third-party connections: Ketner AI больше нет                                                                    | “The owner can disconnect at any time. Ketner revokes the token.”                                                                                         |

С 09.12.2026 согласий два (N8N_GOOGLE_TEMPLATES, 1.4): «Connect Google» — только Календарь,
«Allow Gmail» — Календарь и `gmail.send`. Для проверки главное — экран «Allow Gmail»: на нём видно
`gmail.send`, галочки отмечены. Пошаговая инструкция для записи — отдельным PR. Обязательная часть видео — Gmail (кадры 3, 6, 8, 10, 11); кадры Календаря показывают
продукт целиком, но проверку не требуют.

## 6. Подача (владелец)

1. Шаг 7a слит и выложен: `https://ketner.org/privacy?lang=en` и `https://ketner.org/terms?lang=en`
   открываются по-английски в окне без входа (и с выключенным JavaScript — текст уже в HTML). В
   Branding → App privacy policy link и Terms of service link — эти адреса; **User support email и
   Developer contact information — ketner.support@gmail.com** (08.12.2026: на экране «не проверено»
   ещё виден личный адрес владельца — заменить в Branding до подачи). Бренд опубликован (Published), статус проверки — Verified.
   Если Google попросит повторно проверить бренд из-за новых ссылок — это 2–3 дня, подавать после.
2. ~~Data access → Add or remove scopes: добавить выбранные разрешения (2.1, 2.2).~~ **Сделано
   08.12.2026:** `calendar.app.created` — Non-sensitive, `gmail.send` — Sensitive (обоснование
   пока пустое).
3. Видео загружено в YouTube, видимость Unlisted. Проверить ссылку в окне без входа. Как записать —
   [GOOGLE_VERIFICATION_VIDEO.md](GOOGLE_VERIFICATION_VIDEO.md), разделы 1–2.
4. Verification Center → Data access verification → **Prepare for verification**:
   - только для `gmail.send` — обоснование: готовый текст в GOOGLE_VERIFICATION_VIDEO.md, раздел 3
     (это 4.3 с уточнением про отдельное согласие; Календарь не подаётся: Non-sensitive);
   - ссылка на видео;
   - контакт — ketner.support@gmail.com (её читают каждый день, пока идёт проверка).
5. **Submit for verification**. Сообщить мне дату и что показал статус.
6. На письма Google отвечать в той же переписке. Если просят исправить — прислать мне текст письма
   целиком: поправлю код, политику или обоснование.

## 7. Пока идёт проверка и после

- Таблица работает как раньше: она просит только `drive.file` (раздел 2.3).
- Пилот Gmail видит на «Allow Gmail» экран «Google hasn’t verified this app» → Advanced → Go to
  Ketner AI. Новых пользователей с `gmail.send` — не больше 100, пока проверки нет. Для пилота это
  нормально.
- Календарь открыт всем с 09.12.2026: его согласие без `gmail.send`, предупреждения и лимита нет
  (N8N_GOOGLE_TEMPLATES, 1.4; выключить — там же, раздел 9). Gmail для всех не открывается до
  одобрения.
- Одобрено → шаг 8 (Gmail для всех). При каждом новом разрешении, при смене текста письма по
  существу или новом использовании данных Google — новая проверка.
- Отказ → Google пишет причину. Чаще всего это:
  - слишком широкое разрешение — поэтому раздел 2.1;
  - в видео не видно client ID или экрана согласия целиком;
  - политика не говорит про Calendar и Gmail или недоступна по-английски.

## 8. Решения владельца (06.12.2026)

1. Разрешение Календаря — `calendar.app.created`: свой календарь «Заявки Ketner» (раздел 2.1).
2. Проект — тот же project-ketner-english, клиент — отдельный «Ketner Google Templates»
   (раздел 2.3).
3. Контакт разработчика — ketner.support@gmail.com.
4. (08.12.2026) Консоль: `calendar.app.created` — Non-sensitive, `gmail.send` — Sensitive. Подача —
   только `gmail.send`. Предупреждение «не проверено» и лимит 100 пользователей до проверки — для
   пилота нормально.

Шаги 7b-2 (подключение Google, шаблон Календаря, карточки) и 7b-3 (Gmail с ограничениями отправки,
N8N_GOOGLE_TEMPLATES, 4.1) слиты, пилот Календаря пройден 08.12.2026. SQL 0019 вносится в список
миграций (PR этого шага) — после выкладки шаблон Gmail открывается. Видео для подачи `gmail.send`
(раздел 5) — после пилота Gmail.

## 9. Источники (справка Google, 06.12.2026)

- [Sensitive scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification)
- [Verification requirements](https://support.google.com/cloud/answer/13464321?hl=en)
- [Submitting your app for verification](https://support.google.com/cloud/answer/13461325?hl=en)
- [Submit for brand verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification)
- [Unverified apps](https://support.google.com/cloud/answer/7454865?hl=en)
- [Changes to approved app](https://support.google.com/cloud/answer/13464018?hl=en)
- [Choose Gmail API scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
- [Choose Google Calendar API scopes](https://developers.google.com/workspace/calendar/api/auth)
- [OAuth API verification FAQs](https://support.google.com/cloud/answer/9110914?hl=en-GB)
