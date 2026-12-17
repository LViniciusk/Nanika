#include "app/ApiRouter.hpp"

#include "modules/system/routes.hpp"
#include "utils.hpp"

#include <cstdlib>
#include <utility>

namespace {

bool local_uploads_enabled() {
    if (const char* value = std::getenv("NANIKA_LOCAL_UPLOADS")) {
        return std::string(value) == "true";
    }
    return Utils::get().get_var("NANIKA_LOCAL_UPLOADS", "false") == "true";
}

}  // namespace

ApiRouter::ApiRouter(DatabasePool& pool, AuthService& auth, FolderManager& folder_mgr,
                     FileManager* file_mgr, FileChunker* chunker,
                     GoogleDriveService* gdrive, std::function<void()> cleanup_trigger,
                     bool trust_forwarded, std::string auth_cookie_origin,
                     PubshareManager* pubshare,
                     std::optional<ServerCapabilities> capabilities,
                     KasumiVaultService* kasumi_vault)
    : pool_(&pool),
      auth_routes_(pool, auth, trust_forwarded, std::move(auth_cookie_origin)),
      users_(pool, auth, file_mgr, gdrive,
             [this](const crow::request& request) { return authenticate_request(request); },
             [this]() { trigger_gc_cleanup(); }),
      drive_(pool, folder_mgr, file_mgr, chunker, gdrive,
             [this](const crow::request& request) { return authenticate_request(request); },
             [this]() { return is_local_uploads_enabled(); },
             [this]() { trigger_gc_cleanup(); }),
      sharing_(pool, file_mgr, chunker, gdrive,
               [this](const crow::request& request) { return authenticate_request(request); },
               [this]() { trigger_gc_cleanup(); }, trust_forwarded,
               capabilities && capabilities->is_self_hosted()),
      google_(pool, file_mgr, gdrive, capabilities ? capabilities->local_storage : LocalStoragePolicy{},
              [this](const crow::request& request) { return authenticate_request(request); },
              [this]() { return is_local_uploads_enabled(); },
              [this]() { trigger_gc_cleanup(); }),
      pubshare_(pubshare, [this](const crow::request& request) { return authenticate_request(request); }),
      kasumi_(kasumi_vault, capabilities && capabilities->kasumi_vault_routes_enabled,
              [this](const crow::request& request) { return authenticate_request(request); }),
      cleanup_trigger_(std::move(cleanup_trigger)), capabilities_(capabilities) {
    auth.set_database_pool(pool);
}

bool ApiRouter::is_local_uploads_enabled() const {
    if (capabilities_.has_value()) {
        return capabilities_->local_storage.uploads_enabled;
    }
    return local_uploads_enabled();
}

bool ApiRouter::is_pubshare_enabled() const {
    if (capabilities_.has_value()) {
        return capabilities_->pubshare_enabled;
    }
    return DeploymentConfig::pubshare_enabled_from_environment();
}

void ApiRouter::trigger_gc_cleanup() {
    if (cleanup_trigger_) cleanup_trigger_();
}

std::optional<uint64_t> ApiRouter::authenticate_request(const crow::request& req) const {
    return auth_routes_.authenticate_request(req);
}

void ApiRouter::setup_routes(NanikaCrowApp& app) {
    nanika::system::register_routes(app, pool_, is_pubshare_enabled());
    users_.register_routes(app);
    auth_routes_.register_routes(app);
    drive_.register_routes(app);
    google_.register_upload_recovery(app);
    sharing_.register_routes(app);
    pubshare_.register_routes(app);
    google_.register_account_routes(app);

    if (capabilities_.has_value() && capabilities_->is_self_hosted()) {
        kasumi_.register_routes(app);
    }
}
