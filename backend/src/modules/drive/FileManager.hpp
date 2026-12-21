#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>
#include <utility>
#include <crow_all.h>
#include "app/DeploymentConfig.hpp"

namespace nanika::http {
class JsonBuffer;
}

class DatabasePool;

struct BatchInitItem {
    std::optional<uint64_t> folder_id;
    std::string enc_name;
    std::string name_hash;
    std::string encrypted_fdk;
    uint64_t size_bytes;
    int total_chunks;
    std::string storage_provider;
    std::optional<uint64_t> external_storage_id;
    std::optional<std::string> proxy_external_file_id;
    std::optional<uint64_t> proxy_size_bytes;
    std::optional<std::string> proxy_encrypted_fdk;
    bool is_hidden = false;
};

struct BatchInitResult {
    uint64_t file_id;
    std::optional<uint64_t> folder_id;
    std::string enc_name;
    std::string name_hash;
    std::string storage_provider;
    std::string external_file_id; 
    std::string access_token;     
    std::string root_folder_id;   
};

struct DownloadMetadata {
    std::string storage_provider;
    bool is_upload_complete = false;
    std::string encrypted_name;
    uint64_t size_bytes = 0;
    std::optional<std::string> external_file_id;
    std::optional<uint64_t> external_storage_id;
};

struct ExternalSyncFile {
    uint64_t id;
    std::string external_file_id;
};

struct PendingGoogleRecoveryFile {
    uint64_t external_storage_id;
    std::string name_hash;
    uint64_t size_bytes;
    std::string root_folder_id;
};

struct BatchHardDeleteResult {
    int deleted_count = 0;
    std::vector<std::string> external_files;
};

class FileManager {
public:
    explicit FileManager(DatabasePool& pool, LocalStoragePolicy local_storage_policy = {});
    int init_upload(uint64_t user_id, std::optional<uint64_t> folder_id,
                    const std::string& enc_name, const std::string& name_hash,
                    const std::string& encrypted_fdk,
                    uint64_t size_bytes, int total_chunks,
                    std::optional<std::string> proxy_external_file_id = std::nullopt,
                    std::optional<uint64_t> proxy_size_bytes = std::nullopt,
                    std::optional<std::string> proxy_encrypted_fdk = std::nullopt,
                    bool is_hidden = false);
    std::vector<BatchInitResult> batch_init_uploads(uint64_t user_id, const std::vector<BatchInitItem>& files);
    crow::json::wvalue get_user_quota(uint64_t user_id);
    bool store_local_chunk(uint64_t file_id, uint64_t user_id, int chunk_index,
                           const std::string& binary_data, class FileChunker& chunker);
    bool can_user_download(uint64_t file_id, uint64_t user_id);
    DownloadMetadata get_download_metadata(uint64_t file_id, uint64_t user_id);
    std::string get_file_name(uint64_t file_id, uint64_t user_id);
    std::vector<crow::json::wvalue> get_user_files_paginated(
        uint64_t user_id, int limit, uint64_t after_id = 0,
        std::optional<uint64_t> preview_folder = std::nullopt);
    std::size_t append_user_files_paginated_json(
        uint64_t user_id, int limit, uint64_t after_id,
        std::optional<uint64_t> preview_folder, nanika::http::JsonBuffer& out,
        bool* has_more_out = nullptr, const std::string& ids = {});
    void cancel_pending_local_upload(uint64_t file_id, uint64_t user_id, FileChunker& chunker);
    std::vector<crow::json::wvalue> get_pending_uploads(uint64_t user_id,
                                                         int limit = 500,
                                                         int offset = 0);
    PendingGoogleRecoveryFile get_pending_google_recovery_file(uint64_t file_id, uint64_t user_id);
    PendingGoogleRecoveryFile mark_pending_google_upload_cancelled(uint64_t file_id, uint64_t user_id);
    void require_pending_local_recovery_file(uint64_t file_id, uint64_t user_id);
    crow::json::wvalue get_storage_tree(uint64_t user_id,
                                        const std::string& provider,
                                        std::optional<uint64_t> external_storage_id,
                                        std::optional<uint64_t> folder_id,
                                        int limit, int offset);
    std::vector<int> get_uploaded_chunks(uint64_t file_id, uint64_t user_id);
    std::optional<std::string> delete_file(uint64_t file_id, uint64_t user_id);
    std::optional<std::string> hard_delete_file(uint64_t file_id, uint64_t user_id, class FileChunker* chunker);
    BatchHardDeleteResult batch_hard_delete_files(uint64_t user_id, const std::vector<int>& file_ids, class FileChunker* chunker);
    int batch_delete_files(uint64_t user_id, const std::vector<int>& file_ids);
    crow::json::wvalue update_file(uint64_t file_id, uint64_t user_id, const std::optional<std::string>& enc_name,
        const std::optional<std::string>& name_hash, const std::optional<uint64_t>& folder_id,
        const std::optional<std::string>& encrypted_name_fdk = std::nullopt,
        const std::optional<std::string>& previous_encrypted_name = std::nullopt);
    crow::json::wvalue get_trash(uint64_t user_id);
    std::optional<std::string> restore_file(uint64_t file_id, uint64_t user_id,
        const std::string& encrypted_name = {}, const std::string& name_hash = {},
        const std::optional<std::string>& encrypted_name_fdk = std::nullopt);
    std::vector<std::string> empty_trash(uint64_t user_id, class FileChunker* chunker);
    int init_external_upload(uint64_t user_id, std::optional<uint64_t> folder_id,
                             const std::string& enc_name, const std::string& name_hash,
                             const std::string& encrypted_fdk,
                             uint64_t size_bytes, const std::string& storage_provider,
                             std::optional<uint64_t> external_storage_id = std::nullopt,
                             std::optional<std::string> proxy_external_file_id = std::nullopt,
                             std::optional<uint64_t> proxy_size_bytes = std::nullopt,
                             std::optional<std::string> proxy_encrypted_fdk = std::nullopt,
                             bool is_hidden = false);
    void finalize_external_upload(uint64_t file_id, uint64_t user_id,
                                  const std::string& external_file_id,
                                  std::optional<uint64_t> verified_storage = std::nullopt);
    std::string get_storage_provider(uint64_t file_id, uint64_t user_id);
    std::vector<ExternalSyncFile> get_external_sync_map(
        uint64_t user_id, uint64_t external_storage_id,
        uint64_t after_id = 0, std::optional<int> limit = std::nullopt);
    void cleanup_external_sync(uint64_t user_id, uint64_t external_storage_id, const std::vector<std::string>& missing_external_ids);
    crow::json::wvalue start_storage_move(uint64_t user_id, uint64_t file_id,
                                          const std::string& target_provider,
                                          std::optional<uint64_t> target_external_storage_id,
                                          std::optional<uint64_t> target_available_bytes);
    crow::json::wvalue get_storage_move(uint64_t user_id, uint64_t move_id);
    crow::json::wvalue get_active_storage_moves(uint64_t user_id);
    void set_storage_move_status(uint64_t user_id, uint64_t move_id, const std::string& status);
    uint64_t store_storage_move_chunk(uint64_t user_id, uint64_t move_id, uint64_t item_id,
                                      int chunk_index, std::string_view data, class FileChunker& chunker);
    void update_storage_move_progress(uint64_t user_id, uint64_t move_id, uint64_t item_id, uint64_t transferred_bytes);
    void mark_storage_move_item_uploaded(uint64_t user_id, uint64_t move_id, uint64_t item_id,
                                         std::optional<std::string> target_external_file_id);
    void record_storage_move_failure(uint64_t user_id, uint64_t move_id,
                                    const std::string& error_code, const std::string& failure_stage,
                                    bool retryable,
                                    const std::vector<std::string>& additional_external_file_ids = {},
                                    class FileChunker* chunker = nullptr);
    void clear_storage_move(uint64_t user_id, uint64_t move_id);
    crow::json::wvalue cancel_storage_move(uint64_t user_id, uint64_t move_id,
                                           const std::vector<std::string>& additional_external_file_ids = {},
                                           class FileChunker* chunker = nullptr);
    crow::json::wvalue complete_storage_move(uint64_t user_id, uint64_t move_id, class FileChunker& chunker);

private:
    DatabasePool& pool_;
    LocalStoragePolicy local_storage_policy_{};
};
