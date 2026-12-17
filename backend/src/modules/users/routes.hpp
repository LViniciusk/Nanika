#pragma once

#include "app/CrowApp.hpp"
#include "shared/http/authenticate_request.hpp"

class AuthService;
class DatabasePool;
class FileManager;
class GoogleDriveService;

namespace nanika::users {

class Routes {
public:
    Routes() = default;
    Routes(DatabasePool& pool, AuthService& auth, FileManager* files, GoogleDriveService* google_drive,
           http::AuthenticateRequest authenticate_request, std::function<void()> cleanup);

    void register_routes(NanikaCrowApp& app);

    crow::response handle_update_profile(const crow::request& req);
    crow::response handle_get_quota(const crow::request& req);
    crow::response handle_get_trash_retention(const crow::request& req);
    crow::response handle_set_trash_retention(const crow::request& req);
    crow::response handle_delete_user(const crow::request& req);
    crow::response handle_update_profile_pic(const crow::request& req);
    crow::response handle_get_avatar(const std::string& filename);

private:
    DatabasePool* pool_ = nullptr;
    AuthService* auth_ = nullptr;
    FileManager* file_mgr_ = nullptr;
    GoogleDriveService* gdrive_ = nullptr;
    http::AuthenticateRequest authenticate_request_;
    std::function<void()> trigger_gc_cleanup_;
};

}  // namespace nanika::users
