-- Run only in a new disposable database after applying the baseline.
\set ON_ERROR_STOP on
BEGIN;
DO $$BEGIN
    IF current_database() NOT IN ('nanika_scale_100000','nanika_scale_1000000')
       OR EXISTS (SELECT FROM users) THEN RAISE EXCEPTION 'Expected empty scale lab'; END IF;
END;$$;
INSERT INTO nanika_schema (singleton, version, name, checksum)
VALUES (true, :'version', :'name', :'checksum');
INSERT INTO users(username,email) VALUES ('scale','scale@example.invalid');
-- 1,000 levels followed by 9,000 siblings, including one large directory.
INSERT INTO folders(user_id,parent_id,encrypted_name,name_hash)
SELECT 1,CASE WHEN i=1 THEN NULL WHEN i<=1000 THEN i-1 ELSE 1 END,repeat('d',80),md5(i::text)
FROM generate_series(1,10000) i;
INSERT INTO files(user_id,folder_id,encrypted_name,name_hash,encrypted_fdk,size_bytes,is_upload_complete,deleted_at)
SELECT 1,CASE WHEN i<=10000 THEN 1000 ELSE 1001+(i%9000) END,
       repeat('c',96),md5(i::text),repeat('k',110),i,true,
       CASE WHEN i>:total*0.95 THEN current_timestamp END
FROM generate_series(1,:total) i;
COMMIT;
-- Keep index maintenance within Docker's default 64 MiB shared memory.
VACUUM (ANALYZE, PARALLEL 0) files;
VACUUM (ANALYZE, PARALLEL 0) folders;
