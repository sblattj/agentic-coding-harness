CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_created INTEGER, model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER);
INSERT INTO session VALUES ('ses_A', '/tmp/bk/oc', NULL, 1795950000000, '{"id":"m-big","providerID":"prov","variant":"high"}', 6393, 181, 24, 165888, 0);
INSERT INTO session VALUES ('ses_B', '/tmp/bk/oc', 'ses_A', 1795950001000, '{"id":"m-small","providerID":"prov"}', 1000, 10, 5, 0, 0);
INSERT INTO session VALUES ('ses_Y', '/tmp/bk/oc', NULL, 1795950300000, '{"id":"m-big","providerID":"prov"}', 50, 5, 0, 0, 0);
INSERT INTO session VALUES ('ses_Z', '/tmp/bk/other', NULL, 1795950000000, '{"id":"m-big","providerID":"prov"}', 99999, 9, 0, 0, 0);
