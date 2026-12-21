#pragma once

#include "KasumiPathCache.hpp"
#include <cpr/cpr.h>
#include <deque>
#include <stop_token>
#include <chrono>
#include <cstdint>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

class DatabasePool;

struct KasumiVaultRecord {
    uint64_t id = 0;
    std::string name;
    std::string root_folder_id;
    std::string created_at;
    std::string icon_color;
};

struct KasumiObjectEntry {
    std::string name;
    std::string path;
    uint64_t size_bytes = 0;
    bool is_folder = false;
};

struct KasumiDownloadResult {
    std::string body;
    std::string content_type;
};

class KasumiVaultService {
public:
    explicit KasumiVaultService(DatabasePool& pool, std::string sa_key_file = "");
    virtual ~KasumiVaultService() = default;

    bool is_configured() const noexcept { return configured_; }
    const std::string& service_account_email() const noexcept { return client_email_; }

    static std::optional<std::string> extract_folder_id(std::string_view input);
    static std::optional<std::vector<std::string>> parse_relative_path(
        std::string_view path, bool allow_empty = true);

    std::vector<KasumiVaultRecord> list_vaults(uint64_t user_id);
    KasumiVaultRecord link_vault(uint64_t user_id,
                                 const std::string& name,
                                 const std::string& folder_id_or_url,
                                 const std::string& icon_color = {});
    bool delete_vault(uint64_t user_id, uint64_t vault_id);

    bool queue_paths(uint64_t user_id, uint64_t vault_id, const std::string& scope,
                     uint64_t sequence, const std::vector<std::string>& names);
    void process_next_warmup(std::stop_token stop);
    std::vector<KasumiObjectEntry> list_prefix(uint64_t user_id,
                                               uint64_t vault_id,
                                               const std::string& prefix);
    KasumiDownloadResult download_object(uint64_t user_id,
                                         uint64_t vault_id,
                                         const std::string& relative_path,
                                         bool prefix_only = false);

protected:
    virtual cpr::Response make_post_request(const std::string& url,
                                            const cpr::Payload& payload) const;
    virtual cpr::Response make_get_request(const std::string& url,
                                           const cpr::Header& headers,
                                           int timeout_ms = 30000,
                                           std::size_t max_body_bytes = 0) const;

private:
    using PathCacheEntry = KasumiPathCache::Entry;

    using Ciphertext = std::shared_ptr<const std::string>;
    struct ObjectCacheEntry {
        Ciphertext data;
        std::chrono::steady_clock::time_point expires_at;
    };

    DatabasePool& pool_;
    bool configured_ = false;
    std::string client_email_;
    std::string private_key_id_;
    std::string private_key_pem_;
    std::string token_uri_ = "https://oauth2.googleapis.com/token";

    mutable std::mutex token_mutex_;
    std::string cached_access_token_;
    std::chrono::steady_clock::time_point token_expires_at_{};

    KasumiPathCache path_cache_;
    struct Warmup {
        uint64_t user_id, vault_id, sequence;
        std::string scope;
        std::vector<std::string> names;
        std::chrono::steady_clock::time_point enqueued;
    };
    struct Latest {
        uint64_t sequence, vault_id;
        std::chrono::steady_clock::time_point enqueued;
    };
    std::mutex warmup_mutex_;
    std::condition_variable_any warmup_ready_;
    std::deque<Warmup> warmups_;
    std::unordered_map<std::string, Latest> latest_;
    void cancel_warmups(uint64_t user_id, uint64_t vault_id);
    bool is_current(const Warmup& job);
    bool fetch_warm_batch(const Warmup& job, const std::string& root,
                          const std::vector<std::string>& names, std::stop_token stop);

    std::mutex object_cache_mutex_;
    std::size_t object_cache_bytes_ = 0;
    std::unordered_map<std::string, ObjectCacheEntry> object_cache_;
    std::unordered_map<std::string, std::shared_future<Ciphertext>> object_fetches_;

    std::string fetch_ciphertext(const std::string& root_folder_id,
                                 const std::vector<std::string>& segments,
                                 bool prefix_only = false);
    Ciphertext read_cached_ciphertext(const std::string& cache_key,
                                      const std::string& root_folder_id,
                                      const std::vector<std::string>& segments);
    void cache_ciphertext(const std::string& cache_key, const Ciphertext& data);

    std::string get_access_token();
    std::string get_vault_root_folder_id(uint64_t user_id, uint64_t vault_id);
    PathCacheEntry resolve_path_entry(const std::string& root_folder_id,
                                      const std::vector<std::string>& segments,
                                      const std::string& access_token);
};
