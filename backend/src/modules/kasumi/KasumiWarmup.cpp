#include "KasumiVaultService.hpp"

#include <algorithm>
#include <cctype>
#include <stdexcept>

namespace {
constexpr std::size_t max_jobs = 32;
constexpr std::size_t max_tabs = 256;
constexpr auto job_timeout = std::chrono::seconds(15);

bool valid_hex(const std::string& name, std::size_t size) {
    return name.size() == size && std::all_of(name.begin(), name.end(),
        [](unsigned char c) { return std::isxdigit(c) != 0; });
}
}

bool KasumiVaultService::queue_paths(uint64_t user_id, uint64_t vault_id,
                                     const std::string& scope, uint64_t sequence,
                                     const std::vector<std::string>& names) {
    if (!configured_) throw std::runtime_error("KASUMI_SA_NOT_CONFIGURED");
    if (!valid_hex(scope, 32) || sequence == 0 || names.size() > 48 ||
        !std::all_of(names.begin(), names.end(), [](const auto& name) { return valid_hex(name, 64); }))
        throw std::runtime_error("INVALID_PATH");

    // Validate ownership both on admission and on dispatch. The queue retains
    // encrypted object identifiers only, never credentials or plaintext paths.
    get_vault_root_folder_id(user_id, vault_id);
    const auto key = std::to_string(user_id) + ":" + scope;
    const auto now = std::chrono::steady_clock::now();
    {
        std::scoped_lock lock(warmup_mutex_);
        if (const auto previous = latest_.find(key); previous != latest_.end()) {
            if (previous->second.sequence >= sequence) return false;
        } else if (latest_.size() >= max_tabs) {
            std::erase_if(latest_, [now](const auto& item) {
                return now - item.second.enqueued > std::chrono::minutes(5);
            });
            if (latest_.size() >= max_tabs) return false;
        }
        latest_[key] = {sequence, vault_id, now};
        std::erase_if(warmups_, [&](const Warmup& pending) {
            return pending.scope == key || now - pending.enqueued > job_timeout;
        });
        if (names.empty()) return true;
        if (warmups_.size() >= max_jobs) return false;
        warmups_.push_back({user_id, vault_id, sequence, key, names, now});
    }
    warmup_ready_.notify_one();
    return true;
}

void KasumiVaultService::cancel_warmups(uint64_t user_id, uint64_t vault_id) {
    std::scoped_lock lock(warmup_mutex_);
    std::erase_if(warmups_, [&](const Warmup& pending) {
        return pending.user_id == user_id && pending.vault_id == vault_id;
    });
    // Vault IDs are globally unique. Keep the sequence to fence delayed jobs.
    for (auto& [key, latest] : latest_)
        if (latest.vault_id == vault_id) latest.vault_id = 0;
}

bool KasumiVaultService::is_current(const Warmup& job) {
    std::scoped_lock lock(warmup_mutex_);
    const auto it = latest_.find(job.scope);
    return it != latest_.end() && it->second.sequence == job.sequence &&
           it->second.vault_id == job.vault_id &&
           std::chrono::steady_clock::now() - job.enqueued <= job_timeout;
}

void KasumiVaultService::process_next_warmup(std::stop_token stop) {
    Warmup job;
    {
        std::unique_lock lock(warmup_mutex_);
        warmup_ready_.wait(lock, stop, [&] { return !warmups_.empty(); });
        if (stop.stop_requested()) return;
        job = std::move(warmups_.front());
        warmups_.pop_front();
    }
    if (!is_current(job)) return;
    const auto root = get_vault_root_folder_id(job.user_id, job.vault_id);
    // Groups of twelve keep Drive query URLs short and give a new folder
    // priority between requests. No Google call is made for cache hits.
    for (std::size_t offset = 0; offset < job.names.size(); offset += 12) {
        if (stop.stop_requested() || !is_current(job)) return;
        const auto end = std::min(job.names.size(), offset + 12);
        std::vector<std::string> missing;
        std::vector<KasumiPathCache::Claim> claims;
        for (auto i = offset; i < end; ++i) {
            std::optional<PathCacheEntry> cached;
            auto claim = path_cache_.reserve(root + "/" + job.names[i], false, cached);
            if (!claim) continue;
            missing.push_back(job.names[i]);
            claims.push_back(std::move(*claim));
        }
        if (!missing.empty() && !fetch_warm_batch(job, root, missing, stop)) return;
    }
}
