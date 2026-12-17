#pragma once

#include "PubshareStorage.hpp"

#include <chrono>
#include <cstdint>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

class DatabasePool;

class PubshareManager {
public:
    struct Item {
        uint64_t id = 0;
        std::string public_id;
        std::optional<uint64_t> parent_id;
        bool is_folder = false;
        std::string name;
        std::string mime_type;
        uint64_t size_bytes = 0;
        std::string status;
        int total_chunks = 0;
        int uploaded_chunks = 0;
        bool has_thumbnail = false;
        std::string icon;
        std::string created_at;
        std::string updated_at;
    };

    struct Config {
        uint64_t capacity_bytes = 10ULL * 1024 * 1024 * 1024;
        uint64_t used_bytes = 0;
        int retention_days = 0;
        uint64_t max_file_bytes = 10ULL * 1024 * 1024 * 1024;
        uint64_t chunk_size = PubshareStorage::CHUNK_SIZE;
        bool enabled = true;
    };

    struct UploadInit {
        Item item;
        std::string upload_token;
    };

    struct Thumbnail {
        std::string mime_type;
        std::string data;
    };

    class ReadableFile {
    public:
        const Item& item() const noexcept { return item_; }

    private:
        friend class PubshareManager;
        ReadableFile(Item item, std::string wrapped_key);
        Item item_;
        std::string wrapped_key_;
    };

    explicit PubshareManager(DatabasePool& pool);

    Config get_config();
    bool is_enabled() const noexcept { return enabled_; }
    std::vector<Item> list_items(std::optional<uint64_t> parent_id,
                                 const std::string& search);
    std::vector<Item> list_page(uint64_t after_id, int limit);
    std::vector<Item> list_folders();
    std::optional<Item> get_item(uint64_t id);
    std::optional<Item> get_item_by_public_id(const std::string& public_id);
    std::vector<Item> breadcrumbs(std::optional<uint64_t> folder_id);

    Item create_folder(const std::string& name, std::optional<uint64_t> parent_id, const std::string& icon = {});
    UploadInit init_upload(const std::string& name,
                           const std::string& mime_type,
                           uint64_t size_bytes,
                           std::optional<uint64_t> parent_id);
    void write_chunk(uint64_t id, int chunk_index, const std::string& data,
                     const std::string& upload_token);
    void write_thumbnail(uint64_t id, const std::string& data,
                         const std::string& mime_type,
                         const std::string& upload_token);
    std::optional<Thumbnail> read_thumbnail(uint64_t id);
    Item complete_upload(uint64_t id, const std::string& upload_token);
    void cancel_upload(uint64_t id, const std::string& upload_token);
    void rename_item(uint64_t id, const std::string& name);
    void update_folder_icon(uint64_t id, const std::string& icon);
    void move_item(uint64_t id, std::optional<uint64_t> parent_id);
    void remove_item(uint64_t id);

    std::string read_portion(uint64_t id, uint64_t offset, uint64_t length);
    ReadableFile open_readable_file(uint64_t id);
    std::string read_portion(const ReadableFile& file, uint64_t offset, uint64_t length);
    uint64_t file_size(uint64_t id);

    void set_retention_days(int days);
    bool is_admin(uint64_t user_id);
    void run_cleanup();
    void maybe_cleanup();

private:
    struct RawItem {
        Item item;
        std::string upload_token_hash;
        std::string wrapped_key;
        std::string thumbnail_mime;
    };

    RawItem load_raw(uint64_t id);
    void validate_parent(std::optional<uint64_t> parent_id);
    void ensure_name_available(const std::string& name,
                               std::optional<uint64_t> parent_id,
                               std::optional<uint64_t> ignore_id = std::nullopt);
    std::string normalize_name(const std::string& name) const;
    std::string new_public_id();
    std::string token_hash(const std::string& token) const;
    uint64_t used_bytes();
    int retention_days();
    void delete_storage_file(uint64_t id) noexcept;

    DatabasePool& pool_;
    PubshareStorage storage_;
    uint64_t max_file_bytes_ = 10ULL * 1024 * 1024 * 1024;
    bool enabled_ = true;
    std::mutex cleanup_mutex_;
    std::chrono::steady_clock::time_point last_cleanup_{};
};
