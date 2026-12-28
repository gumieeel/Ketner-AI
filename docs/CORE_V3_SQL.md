# SQL-предложения для Ketner v3 (0029, 0030)

К [CORE_V3.md](CORE_V3.md), раздел 9.1. Обе перенесены в `migration-list.ts` дословно, у каждой есть
тест на Postgres: применение, ограничения, откат и повторное применение.

## 0029: сценарии, запуски, журнал, приём форм

Одобрено 24.12.2026 ([#276](https://github.com/gumieeel/Ketner-AI/pull/276)), перенесено в
`migration-list.ts`. Текст: [0029_scenarios.proposal.sql](core-v3/0029_scenarios.proposal.sql), откат:
[0029_scenarios.rollback.sql](core-v3/0029_scenarios.rollback.sql).

## 0030: факты и отметка о визите

Только добавление: новая таблица и две пустые колонки. По решению владельца от 26.12.2026
([WORKFLOW.md](WORKFLOW.md), правило 2) сливается после ревью. Текст:
[0030_business_facts.proposal.sql](core-v3/0030_business_facts.proposal.sql), откат:
[0030_business_facts.rollback.sql](core-v3/0030_business_facts.rollback.sql).

От черновика 24.12 отличается одним: отметка о визите не требует статуса `confirmed`. С прежним
ограничением отмена или перенос уже отмеченной записи падали бы с ошибкой базы.
