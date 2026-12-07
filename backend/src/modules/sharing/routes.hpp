#pragma once

#include "app/CrowApp.hpp"
#include "repository.hpp"
#include "shared/http/authenticate_request.hpp"

class FileManager;
class FileChunker;
class GoogleDriveService;

namespace nanika::sharing {

class Routes {
public:
    Routes() = default;
    Routes(DatabasePool& pool, FileManager* files, FileChunker* chunker, GoogleDriveService* google,
           http::AuthenticateRequest authenticate, std::function<void()> cleanup, bool trust_forwarded,
           bool allow_google_share_proxy);

    void register_routes(NanikaCrowApp& app);

    crow::response handle_share_file(const crow::request& req, int file_id);
    crow::response handle_get_shared_file(const crow::request& req, const std::string& uuid);
    crow::response handle_list_shares(const crow::request& req, int file_id);
    crow::response handle_revoke_share(const crow::request& req, const std::string& uuid);
    crow::response handle_get_share_metadata(const crow::request& req, const std::string& uuid);
    crow::response handle_get_share_accesses(const crow::request& req, int file_id);
    crow::response handle_count_shared_download(const crow::request& req, const std::string& uuid);

private:
    std::optional<uint64_t> authenticate_request(const crow::request& req) const;
    void trigger_gc_cleanup();

    std::optional<Repository> repository_;
    FileManager* file_mgr_ = nullptr;
    FileChunker* chunker_ = nullptr;
    GoogleDriveService* gdrive_ = nullptr;
    http::AuthenticateRequest authenticate_;
    std::function<void()> cleanup_;
    bool trust_forwarded_ = false;
    bool allow_google_share_proxy_ = false;
};

}  // namespace nanika::sharing
