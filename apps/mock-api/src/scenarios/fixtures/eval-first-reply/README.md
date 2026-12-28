# Набор заявок для проверки первого ответа

docs/INTERNAL_EVALS.md, шаг V3-4. Заявки вымышленные, бизнесы — из `eval-agent/businesses.json`.
Скрипт `scripts/eval-first-reply.ts`, промпт `scenarios/first-reply.ts`.

- `dev.json` — рабочая часть: по её ошибкам можно править промпт.
- `holdout.json` — отложенная часть: на ней не настраивают, в отчёте — только счёт.
- `holdout.lock` — sha256 содержимого `holdout.json` (по `JSON.stringify` разобранного файла).

`write` — указание владельца из шага сценария. Общие критерии для всех заявок — в скрипте.
