-- Откат 0039_customers. Удаляет базу клиентов: только по решению владельца.
ALTER TABLE deals DROP COLUMN customer_id;
DROP TABLE customers;
