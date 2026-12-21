BEGIN;
DROP INDEX idx_files_user_folder_complete;
CREATE INDEX idx_files_user_folder_complete ON files USING btree (user_id, folder_id, id) WHERE ((is_upload_complete = true) AND (deleted_at IS NULL));
CREATE INDEX idx_files_trash_cursor ON files USING btree (user_id, id) WHERE deleted_at IS NOT NULL AND NOT is_external_cleanup_pending;
COMMIT;
