#pragma once

#include "app/CrowApp.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/auth/routes.hpp"
#include "modules/drive/routes.hpp"
#include "modules/google_drive/routes.hpp"
#include "modules/sharing/routes.hpp"
#include "app/DeploymentConfig.hpp"
#include "modules/kasumi/routes.hpp"
#include "modules/pubshare/routes.hpp"
#include "modules/users/routes.hpp"

class FileManager;
class FolderManager;
class FileChunker;
class GoogleDriveService;
class PubshareManager;
class KasumiVaultService;

#include <optional>
#include <cstdint>
#include <string>
#include <functional>

class ApiRouter {
public:
    ApiRouter() = default;
    ApiRouter(DatabasePool& pool, AuthService& auth, FolderManager& folder_mgr,
              FileManager* file_mgr = nullptr, FileChunker* chunker = nullptr,
              GoogleDriveService* gdrive = nullptr,
              std::function<void()> cleanup_trigger = {},
              bool trust_forwarded = false,
              std::string auth_cookie_origin = {},
              PubshareManager* pubshare = nullptr,
              std::optional<ServerCapabilities> capabilities = std::nullopt,
              KasumiVaultService* kasumi_vault = nullptr);

    void setup_routes(NanikaCrowApp& app);

#ifdef NANIKA_TESTING
    nanika::sharing::Routes& sharing_routes_for_testing() { return sharing_; }
    nanika::google_drive::Routes& google_routes_for_testing() { return google_; }
    nanika::auth::Routes& auth_routes_for_testing() { return auth_routes_; }
    nanika::drive::Routes& drive_routes_for_testing() { return drive_; }
    nanika::users::Routes& users_routes_for_testing() { return users_; }
    nanika::pubshare::Routes& pubshare_routes_for_testing() { return pubshare_; }
#endif

private:
    DatabasePool* pool_ = nullptr;
    nanika::auth::Routes auth_routes_;
    nanika::users::Routes users_;
    nanika::drive::Routes drive_;
    nanika::sharing::Routes sharing_;
    nanika::google_drive::Routes google_;
    nanika::pubshare::Routes pubshare_;
    nanika::kasumi::Routes kasumi_;
    std::function<void()> cleanup_trigger_;
    std::optional<ServerCapabilities> capabilities_;

    bool is_local_uploads_enabled() const;
    bool is_pubshare_enabled() const;
    std::optional<uint64_t> authenticate_request(const crow::request& req) const;
    void trigger_gc_cleanup();
};
