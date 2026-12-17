-- Откат 0025_payments. Пропадают подписки, журнал вебхуков и выданные ссылки на оплату у нас;
-- у провайдера (Dodo) подписки и платежи остаются. Тарифы от администратора (account_tiers) не
-- затрагиваются. До отката — PAYMENTS=off, иначе вебхуки будут падать с 500 (Dodo их повторит).

DROP TABLE IF EXISTS payment_checkouts;
DROP TABLE IF EXISTS payment_events;
DROP TABLE IF EXISTS payment_subscriptions;
