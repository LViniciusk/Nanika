#pragma once

#include "app/CrowApp.hpp"
#include "app/DeploymentConfig.hpp"
#include "shared/http/authenticate_request.hpp"

class DatabasePool;
class FileManager;
class GoogleDriveService;

namespace nanika::google_drive {

class Routes {
public:
    Routes() = default;
    Routes(DatabasePool& pool, FileManager* files, GoogleDriveService* google,
           LocalStoragePolicy local_storage, http::AuthenticateRequest authenticate,
           std::function<bool()> local_uploads_enabled,
           std::function<void()> cleanup);

    void register_upload_recovery(NanikaCrowApp& app);
    void register_account_routes(NanikaCrowApp& app);

    crow::response handle_get_external_upload_recovery_context(const crow::request& req, int file_id);
    crow::response handle_create_external_upload_session(const crow::request& req, int file_id);
    crow::response handle_cancel_external_upload(const crow::request& req, int file_id);
    crow::response handle_link_google_drive(const crow::request& req);
    crow::response handle_get_google_accounts(const crow::request& req);
    crow::response handle_get_storage_targets(const crow::request& req);
    crow::response handle_unlink_google_account(const crow::request& req, int account_id);
    crow::response handle_generate_google_state(const crow::request& req);
    crow::response handle_finalize_external_upload(const crow::request& req, int file_id);
    crow::response handle_get_google_sync_map(const crow::request& req, int account_id);
    crow::response handle_google_sync_cleanup(const crow::request& req, int account_id);

private:
    std::optional<uint64_t> authenticate_request(const crow::request& req) const;
    bool is_local_uploads_enabled() const;
    void trigger_gc_cleanup();

    DatabasePool* pool_ = nullptr;
    FileManager* file_mgr_ = nullptr;
    GoogleDriveService* gdrive_ = nullptr;
    LocalStoragePolicy local_storage_;
    http::AuthenticateRequest authenticate_;
    std::function<bool()> local_uploads_enabled_;
    std::function<void()> cleanup_;
};

}  // namespace nanika::google_drive
