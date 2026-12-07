#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include <crow_all.h>

class DatabasePool;

namespace nanika::sharing {

class Repository {
public:
    explicit Repository(DatabasePool& pool) : pool_(pool) {}

    struct ShareOptions {
        std::optional<int> expires_in_hours;
        std::optional<std::string> password;
        std::optional<int> max_downloads;
    };
    struct ExternalShareTarget {
        uint64_t external_storage_id = 0;
        std::string external_file_id;
    };
    std::string update_share(uint64_t file_id, uint64_t user_id, const std::string& share_uuid,
                             const ShareOptions& options, bool change_expiration,
                             bool change_password, bool change_limit);
    std::string share_file(uint64_t file_id, uint64_t user_id,
                           const std::string& encrypted_name_fdk,
                           const ShareOptions& options = {});
    struct SharedFileInfo {
        uint64_t share_id = 0;
        uint64_t file_id = 0;
        std::string encrypted_name;
        size_t size_bytes = 0;
        std::string storage_provider = "local";
        std::optional<uint64_t> external_storage_id;
        std::optional<std::string> external_file_id;
        std::optional<int> max_downloads;
        int download_count = 0;
        std::string transfer_token;
    };
    enum class ShareDownloadCount { None, LocalOnly, AnyProvider };
    SharedFileInfo get_shared_file_info(const std::string& uuid,
                                       const std::string& password,
                                       ShareDownloadCount accounting,
                                       const std::string& ip_prefix, const std::string& transfer_token = {});
    std::vector<crow::json::wvalue> list_shares(uint64_t file_id, uint64_t user_id);
    std::optional<ExternalShareTarget> revoke_share(const std::string& share_uuid, uint64_t user_id);
    std::optional<ExternalShareTarget> get_share_external_target_by_uuid(const std::string& share_uuid);
    crow::json::wvalue get_shared_file_metadata(const std::string& uuid,
                                                const std::string& password,
                                                const std::string& ip_prefix);
    crow::json::wvalue get_share_accesses(uint64_t file_id, uint64_t user_id);

private:
    DatabasePool& pool_;
};

}  // namespace nanika::sharing
