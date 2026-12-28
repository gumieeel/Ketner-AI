# Набор для проверки сообщения о визите

docs/INTERNAL_EVALS.md. Визиты вымышленные, бизнесы — из `eval-agent/businesses.json`. Скрипт
`scripts/eval-first-reply.ts --set visit`, промпт — `visitSystemPrompt` в `scenarios/first-reply.ts`.

- `dev.json` — рабочая часть, `holdout.json` — отложенная: на ней не настраивают, в отчёте — только счёт.
- `holdout.lock` — sha256 содержимого `holdout.json`.

`write` — указание владельца из шага сценария, `visit` — что известно о записи.
