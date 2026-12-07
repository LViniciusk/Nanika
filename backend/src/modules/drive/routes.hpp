#pragma once

#include "app/CrowApp.hpp"
#include "shared/http/authenticate_request.hpp"

class DatabasePool;
class FileManager;
class FolderManager;
class FileChunker;
class GoogleDriveService;

namespace nanika::drive {

class Routes {
public:
    Routes() = default;
    Routes(DatabasePool& pool, FolderManager& folders, FileManager* files, FileChunker* chunker,
           GoogleDriveService* google, http::AuthenticateRequest authenticate,
           std::function<bool()> local_uploads_enabled, std::function<void()> cleanup);

    void register_routes(NanikaCrowApp& app);

    crow::response handle_init_vault(const crow::request& req);
    crow::response handle_get_vault_verification(const crow::request& req);
    crow::response handle_create_folder(const crow::request& req);
    crow::response handle_batch_create_folders(const crow::request& req);
    crow::response handle_get_pinned_folders(const crow::request& req);
    crow::response handle_pin_folder(const crow::request& req, int folder_id);
    crow::response handle_unpin_folder(const crow::request& req, int folder_id);
    crow::response handle_reorder_pinned_folders(const crow::request& req);
    crow::response handle_list_folder_contents(const crow::request& req, int folder_id);
    crow::response handle_get_tree(const crow::request& req);
    crow::response handle_update_file(const crow::request& req, int file_id);
    crow::response handle_update_folder(const crow::request& req, int folder_id);
    crow::response handle_get_storage_tree(const crow::request& req);
    crow::response handle_init_file_upload(const crow::request& req);
    crow::response handle_batch_init_uploads(const crow::request& req);
    crow::response handle_upload_chunk(const crow::request& req, int file_id);
    crow::response handle_download_file(const crow::request& req, int file_id);
    crow::response handle_get_uploaded_chunks(const crow::request& req, int file_id);
    crow::response handle_get_pending_uploads(const crow::request& req);
    crow::response handle_cancel_pending_local_upload(const crow::request& req, int file_id);
    crow::response handle_get_pending_upload_recovery_prefix(const crow::request& req, int file_id);
    crow::response handle_delete_file(const crow::request& req, int file_id);
    crow::response handle_batch_delete(const crow::request& req);
    crow::response handle_delete_folder(const crow::request& req, int folder_id);
    crow::response handle_trash_folder(const crow::request& req, int folder_id);
    crow::response handle_trash_file(const crow::request& req, int file_id);
    crow::response handle_restore_folder(const crow::request& req, int folder_id);
    crow::response handle_restore_file(const crow::request& req, int file_id);
    crow::response handle_get_trash(const crow::request& req);
    crow::response handle_empty_trash(const crow::request& req);
    crow::response handle_hard_delete_file(const crow::request& req, int file_id);
    crow::response handle_batch_hard_delete(const crow::request& req);
    crow::response handle_batch_delete_folders(const crow::request& req);
    crow::response handle_batch_hard_delete_folders(const crow::request& req);
    crow::response handle_hard_delete_folder(const crow::request& req, int folder_id);
    crow::response handle_start_storage_move(const crow::request& req, int file_id);
    crow::response handle_get_active_storage_moves(const crow::request& req);
    crow::response handle_get_storage_move(const crow::request& req, int move_id);
    crow::response handle_pause_storage_move(const crow::request& req, int move_id);
    crow::response handle_resume_storage_move(const crow::request& req, int move_id);
    crow::response handle_cancel_storage_move(const crow::request& req, int move_id);
    crow::response handle_clear_storage_move(const crow::request& req, int move_id);
    crow::response handle_storage_move_failure(const crow::request& req, int move_id);
    crow::response handle_storage_move_progress(const crow::request& req, int move_id);
    crow::response handle_upload_storage_move_chunk(const crow::request& req, int move_id, int item_id, int chunk_index);
    crow::response handle_get_storage_move_chunks(const crow::request& req, int move_id, int item_id);
    crow::response handle_get_storage_move_source(const crow::request& req, int move_id, int item_id);
    crow::response handle_storage_move_target_uploaded(const crow::request& req, int move_id, int item_id);
    crow::response handle_reconcile_storage_move(const crow::request& req, int move_id);
    crow::response handle_create_storage_move_google_session(const crow::request& req, int move_id, int item_id);
    crow::response handle_complete_storage_move(const crow::request& req, int move_id);

private:
    void register_catalog(NanikaCrowApp& app);
    void register_transfers(NanikaCrowApp& app);
    void register_trash(NanikaCrowApp& app);
    void register_storage_moves(NanikaCrowApp& app);

    std::optional<uint64_t> authenticate_request(const crow::request& req) const;
    bool is_local_uploads_enabled() const;
    void trigger_gc_cleanup();

    DatabasePool* pool_ = nullptr;
    FolderManager* folder_mgr_ = nullptr;
    FileManager* file_mgr_ = nullptr;
    FileChunker* chunker_ = nullptr;
    GoogleDriveService* gdrive_ = nullptr;
    http::AuthenticateRequest authenticate_;
    std::function<bool()> local_uploads_enabled_;
    std::function<void()> cleanup_;
};

}  // namespace nanika::drive
