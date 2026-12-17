BEGIN;
DROP INDEX idx_files_user_folder_complete;
DROP INDEX idx_files_trash_cursor;
CREATE INDEX idx_files_user_folder_complete ON files USING btree (user_id, folder_id) WHERE ((is_upload_complete = true) AND (deleted_at IS NULL));
COMMIT;
