# Проверка `gmail.send`: запись видео и текст обоснования

Инструкция для владельца к шагам 7c и 7d из [GOOGLE_APP_VERIFICATION.md](GOOGLE_APP_VERIFICATION.md)
(разделы 5 и 6). Подаётся **только `gmail.send`**: `calendar.app.created` — Non-sensitive, проверки
не требует.

Составлено 09.12.2026. Видео записывается **после выкладки PR «Google Календарь для всех; Gmail —
отдельным согласием»** (N8N_GOOGLE_TEMPLATES.md, 1.4): в нём Gmail просится отдельным согласием
«Allow Gmail», и именно этот экран нужен Google.

Содержание:

1. Подготовка (один раз, до записи).
2. Запись: кадр за кадром — что открыть, что нажать, подпись на экране.
3. Текст обоснования — вставить в форму как есть.
4. Подача и после неё.

## 1. Подготовка

**Google Cloud (project-ketner-english → Google Auth Platform):**

1. Branding: User support email и Developer contact information — **ketner.support@gmail.com**.
   Сохранить. Проверить: Privacy policy link — `https://ketner.org/privacy?lang=en`, Terms of
   service link — `https://ketner.org/terms?lang=en`.
2. Data access: `gmail.send` в Sensitive, `calendar.app.created` в Non-sensitive (уже так с
   08.12.2026). Других разрешений у проекта, кроме `drive.file` Таблицы и `openid`/`email`, нет.
3. Audience: статус **In production**.

**Аккаунты:**

- **Ketner** — аккаунт владельца (он в пилоте Gmail; у других аккаунтов блок Gmail пишет «coming a
  little later»). Тариф активен, у агента опубликована страница (Agent page link открывается).
- **Google «владельца» для видео** — отдельный тестовый аккаунт Gmail без личной почты и событий.
  Лучше такой, который ещё не подключали к Ketner: тогда календарь назовётся «Ketner requests».
  Если подключали — в Google Календаре удалить старый «Заявки Ketner» / «Ketner requests», а на
  myaccount.google.com → Security → Your connections to third-party apps удалить Ketner AI.
  Язык аккаунта — English (myaccount.google.com → Personal info → Language), чтобы экран согласия
  был по-английски.
- **Почта «клиента»** — любой другой ящик (не тот, что выше), открыть во втором окне.

**Кабинет Ketner перед записью:**

1. Язык кабинета — **English** (переключатель языка в меню или Settings → Interface language).
   Язык важен **до** включения шаблонов: на нём создаются календарь, событие и письмо.
2. My automations → агент → раздел **Requests** → карточка **Google Calendar and Gmail**. Если
   Google уже подключён (после пилота) — «Disconnect Google» → подтвердить. Карточка должна
   показывать «Connect Google».

**Запись:**

- Браузер без расширений и закладок, окно на весь экран, масштаб 110–125% — адресная строка должна
  читаться.
- Запись экрана 1080p, 3–6 минут. Голос не нужен: подписи ниже — текстом поверх видео (в
  редакторе) или крупным текстом в кадре перед каждым шагом.
- Пароли вводить до записи: войти в Ketner и в тестовый Google заранее.
- Если ошиблись — записать кадр заново, видео можно склеить.

## 2. Запись

Подписи — в правой колонке; вставлять дословно. Обязательные для проверки кадры — **1, 4–10 и
12**: политика, экран согласия с `gmail.send`, одобрение текста, отправка письма, отключение. Кадры
Календаря (2, 3, 11) показывают продукт целиком.

| #   | Что открыть и что нажать                                                                                                                                                                                                                                                                                                                                                        | Подпись (EN)                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `https://ketner.org` (без входа) → прокрутить до подвала → Privacy Policy, или сразу `https://ketner.org/privacy?lang=en`. Прокрутить до пунктов «Google Calendar — only if you connect it yourself…» и «Gmail — only if you connect it yourself…», задержаться на 3–5 секунд. Затем пункт про Google API Services User Data Policy                                             | “This is Ketner AI. Small businesses build AI agents that answer their customers. Our privacy policy explains how we use Gmail data and follows the Google API Services User Data Policy, including Limited Use.”      |
| 2   | Войти в кабинет → My automations → агент → раздел Requests → карточка Google Calendar and Gmail. Навести на текст «Ketner will ask Google for one permission…» → «Connect Google» → экран согласия Google (Calendar) → Continue / Allow → возврат: «Google account … is connected.»                                                                                             | “The owner connects Google for the calendar first. This step asks only for a secondary calendar — not for Gmail.”                                                                                                      |
| 3   | В блоке Request → Google Calendar: How long after the request — «Immediately», Duration — «15 min» → «Create events»                                                                                                                                                                                                                                                            | “Ketner creates a separate calendar, Ketner requests, and adds events only there.”                                                                                                                                     |
| 4   | Блок **Client confirmation from Gmail**: показать текст «For this, Ketner will ask Google for one more permission: to send email on your behalf. Ketner can’t read your mail…» → «**Allow Gmail**»                                                                                                                                                                              | “To send a confirmation from the owner’s own Gmail, Ketner asks for one more permission, only when the owner wants this feature.”                                                                                      |
| 5   | Экран Google «Google hasn’t verified this app» (пока проверки нет — так и должно быть) → Advanced → Go to … (unsafe). **Экран согласия**: остановиться на 5 секунд. Навести на название **Ketner AI**. Приблизить адресную строку — видно `client_id=…apps.googleusercontent.com`. Показать строку «Send email on your behalf» и отмеченную галочку. Язык внизу слева — English | “This is the OAuth consent screen. The app name is Ketner AI, and the OAuth client ID is in the address bar. The only new scope is gmail.send — Send email on your behalf. Ketner gets no read access to the mailbox.” |
| 6   | Continue → возврат в кабинет: «Gmail is allowed — you can turn on the client confirmation.»                                                                                                                                                                                                                                                                                     | “After consent the owner returns to Ketner.”                                                                                                                                                                           |
| 7   | Email text — «Short», Signature — название агента → «**Show the email**» → задержаться на показе (тема, текст, подпись, «This is what the client sees…») → «**Turn on and send this email**». Показать строку про ограничения: «One email per address per day and no more than 30 emails a day per agent…»                                                                      | “The owner sees the exact email and approves it. Ketner sends only this approved text: one email per request, at most one per address per day and 30 per agent per day.”                                               |
| 8   | Второе окно (без входа): Agent page link → «Leave a request» → Name: `Anna`, Phone, messenger or email: адрес «клиента», Question: `Do you work on Saturdays?` → «Send request» → «Thank you! Your request has been sent…»                                                                                                                                                      | “A customer leaves a request with an email address on the agent’s page.”                                                                                                                                               |
| 9   | Кабинет → Requests: обновить страницу через 1–2 минуты → у новой заявки отметки «in Calendar» и «**email sent**»                                                                                                                                                                                                                                                                | “Ketner adds the request to the calendar and sends one confirmation.”                                                                                                                                                  |
| 10  | Ящик «клиента»: письмо от адреса тестового Google, тема «…: we have received your request», текст — как в показе, «Hello, Anna!». Затем тестовый Gmail → **Sent**: то же письмо                                                                                                                                                                                                 | “This is the confirmation sent with the gmail.send scope, from the owner’s own address. The customer can reply directly to the business.”                                                                              |
| 11  | Необязательно, 5 секунд: Google Calendar тестового аккаунта → календарь «Ketner requests» → событие «Contact Anna …» без участников                                                                                                                                                                                                                                             | “This event was created with the Calendar scope. It has no attendees.”                                                                                                                                                 |
| 12  | Кабинет → «Disconnect Google» → подтверждение → «Google is disconnected, access revoked.» → myaccount.google.com → Security → Your connections to third-party apps & services: Ketner AI в списке нет                                                                                                                                                                           | “The owner can turn the email off or disconnect Google at any time. Ketner revokes the token.”                                                                                                                         |

Если на кадре 5 после выбора аккаунта в адресной строке нет `client_id=` — показать адрес на
первом экране Google (сразу после нажатия «Allow Gmail»), до выбора аккаунта: там он есть всегда.

Если Google покажет на экране согласия и Календарь («already has access» или вторую строку) — это
нормально: шаг Gmail просит Календарь и Gmail вместе. Галочки не снимать.

**После записи:**

1. Посмотреть видео целиком: название приложения, `client_id` и «Send email on your behalf»
   читаются, личных данных нет.
2. YouTube → загрузить → Visibility **Unlisted**. Открыть ссылку в окне без входа — видео играет.
3. Название видео: `Ketner AI — gmail.send OAuth verification demo`.

## 3. Текст обоснования

Verification Center → Data access verification → Prepare for verification → для
`https://www.googleapis.com/auth/gmail.send`. Это тот же текст, что в GOOGLE_APP_VERIFICATION, 4.3,
с одним уточнением: Gmail просится отдельным согласием.

Если форма делит ответ на «How will the scopes be used?» и «Why are narrower scopes insufficient?»,
вставить первый абзац в первое поле, а второй — во второе. Если поле одно — оба абзаца подряд.

**Полный текст** (около 1 800 знаков):

```text
Ketner AI lets a small business build an AI agent that answers its customers on the business's website and in Telegram. When a customer leaves a request with an email address, the business owner can turn on "Client confirmation from Gmail" for that agent. Ketner then sends one confirmation email to that customer from the owner's own Gmail address, so the customer gets the reply from the business they contacted and can answer it directly. Ketner asks for gmail.send separately, only when the owner chooses this feature; connecting Google for the calendar does not request it. The owner sees and approves the exact email text and signature before turning the feature on; only the owner can change the text, and each change is approved again. Ketner sends at most one email per request and only to the address the customer entered. Because that address is typed by a website visitor, Ketner limits sending to protect recipients and the owner's account: at most one confirmation to the same address per agent in 24 hours and at most 30 confirmations per agent per day; requests themselves are rate-limited per visitor. Apart from the customer's name, which is included only if it looks like a name, nothing from the request is put into the email. Ketner does not read, search, label or delete any email, and does not use Gmail data for advertising or to train AI models. The owner can turn the feature off or disconnect Google at any time; disconnecting revokes the token.

Narrower scopes: gmail.send is the narrowest Gmail scope that allows sending, and it grants no read access. Google recommends it for apps that only send email. Ketner's own mail service would not meet the need: the customer must receive the confirmation from, and be able to reply to, the business's own address.
```

**Короткий текст** — если форма не примет полный (около 830 знаков):

```text
When a customer leaves a request with an email address on a business's AI agent, the owner can turn on "Client confirmation from Gmail". Ketner then sends one confirmation from the owner's own Gmail, so the customer can reply to the business directly. gmail.send is requested separately, only when the owner turns this on. The owner approves the exact text before sending. Limits: one email per request, one per address per agent in 24 hours, 30 per agent per day. Ketner never reads, searches or deletes email and does not use Gmail data for ads or AI training. Disconnecting Google revokes the token.

Narrower scopes: gmail.send is the narrowest Gmail scope that allows sending and grants no read access. Our own mail service would not work: the customer must get the email from, and reply to, the business's own address.
```

Ссылки, если форма просит (до трёх): `https://ketner.org/privacy?lang=en` и
`https://ketner.org/terms?lang=en` (по-английски без переключателя открываются только они).

Тексты сверены с кодом на 09.12.2026: пределы и имя — `n8n/gmail-message.ts` (`GMAIL_DAILY_LIMIT_PER_AGENT`,
`clientNameOf`), учёт отправок — `n8n/delivery.ts`, отдельное согласие — N8N_GOOGLE_TEMPLATES, 1.4. Если что-то в коде
поменяется до подачи — поправлю здесь и в GOOGLE_APP_VERIFICATION, 4.3.

## 4. Подача и после неё

1. Verification Center → Data access verification → **Prepare for verification**:
   - `gmail.send` — текст из раздела 3;
   - ссылка на видео YouTube (Unlisted);
   - контакт — ketner.support@gmail.com.
2. **Submit for verification**. Прислать мне дату подачи и статус, который показал Verification
   Center.
3. Читать ketner.support@gmail.com каждый день. Письма Google — отвечать в той же переписке. Если
   просят исправить — прислать письмо целиком: поправлю код, политику или текст.
4. Одобрено → сообщить мне: небольшой PR открывает Gmail всем (N8N_GOOGLE_TEMPLATES, раздел 7,
   строка 8).
