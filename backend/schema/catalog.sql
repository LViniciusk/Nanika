WITH entries(kind, relation, name, definition) AS (
  SELECT 'column', table_name, column_name,
         concat_ws('|', udt_name, is_nullable, character_maximum_length, column_default)
    FROM information_schema.columns WHERE table_schema = 'public'
  UNION ALL
  SELECT 'constraint', conrelid::regclass::text, conname, pg_get_constraintdef(oid)
    -- Column nullability is already captured above. PostgreSQL 18+ also
    -- emits a separate NOT NULL constraint for each non-nullable column.
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
  UNION ALL
  SELECT 'index', tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
  UNION ALL
  SELECT 'trigger', tgrelid::regclass::text, tgname, pg_get_triggerdef(t.oid)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal
  UNION ALL
  SELECT 'function', '', proname, pg_get_functiondef(oid)
    FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
)
SELECT coalesce(json_agg(entries ORDER BY kind COLLATE "C", relation COLLATE "C", name COLLATE "C", definition COLLATE "C"), '[]')
FROM entries;
