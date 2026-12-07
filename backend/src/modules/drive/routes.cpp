#include "routes.hpp"

#include <utility>

namespace nanika::drive {

Routes::Routes(DatabasePool& pool, FolderManager& folders, FileManager* files, FileChunker* chunker,
               GoogleDriveService* google, http::AuthenticateRequest authenticate,
               std::function<bool()> local_uploads_enabled, std::function<void()> cleanup)
    : pool_(&pool), folder_mgr_(&folders), file_mgr_(files), chunker_(chunker), gdrive_(google),
      authenticate_(std::move(authenticate)), local_uploads_enabled_(std::move(local_uploads_enabled)),
      cleanup_(std::move(cleanup)) {}

void Routes::register_routes(NanikaCrowApp& app) {
    register_catalog(app);
    register_transfers(app);
    register_trash(app);
    register_storage_moves(app);
}

std::optional<uint64_t> Routes::authenticate_request(const crow::request& req) const {
    return authenticate_ ? authenticate_(req) : std::nullopt;
}

bool Routes::is_local_uploads_enabled() const {
    return local_uploads_enabled_ && local_uploads_enabled_();
}

void Routes::trigger_gc_cleanup() {
    if (cleanup_) cleanup_();
}

}  // namespace nanika::drive
