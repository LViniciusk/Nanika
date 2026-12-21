#pragma once

#include <chrono>
#include <condition_variable>
#include <list>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>

// Positive path mappings only. An absent row from a partial folder listing
// never proves that a requested object does not exist.
class KasumiPathCache {
public:
    struct Entry {
        std::string file_id;
        bool is_folder = false;
        std::chrono::steady_clock::time_point expires_at;
    };

    explicit KasumiPathCache(std::size_t entries = 65536, std::size_t bytes = 32 * 1024 * 1024)
        : entry_limit_(entries), byte_limit_(bytes) {}

    std::optional<Entry> get(const std::string& key) {
        std::scoped_lock lock(mutex_);
        return lookup(key);
    }

    void put(const std::string& key, Entry entry) {
        const auto cost = 2 * key.size() + entry.file_id.size();
        std::scoped_lock lock(mutex_);
        if (auto old = paths_.find(key); old != paths_.end()) evict(old->second);
        if (cost > byte_limit_ || !entry_limit_) return;
        while (lru_.size() >= entry_limit_ || bytes_ + cost > byte_limit_)
            evict(lru_.begin());
        lru_.push_back({key, std::move(entry), cost});
        paths_.emplace(key, std::prev(lru_.end()));
        bytes_ += cost;
    }

    // A foreground read waits only for its own object. Prefetch never queues
    // behind a reader. Destruction releases a claim even on cancellation.
    class Claim {
    public:
        Claim(KasumiPathCache& owner, std::string key)
            : owner_(&owner), key_(std::move(key)) {}
        Claim(Claim&& other) noexcept
            : owner_(std::exchange(other.owner_, nullptr)), key_(std::move(other.key_)) {}
        ~Claim() {
            if (!owner_) return;
            {
                std::scoped_lock lock(owner_->mutex_);
                owner_->pending_.erase(key_);
            }
            owner_->ready_.notify_all();
        }
    private:
        KasumiPathCache* owner_;
        std::string key_;
    };

    std::optional<Claim> reserve(const std::string& key, bool wait,
                                 std::optional<Entry>& cached) {
        std::unique_lock lock(mutex_);
        if (wait) ready_.wait(lock, [&] { return !pending_.contains(key); });
        cached = lookup(key);
        if (cached || !pending_.insert(key).second) return std::nullopt;
        return Claim{*this, key};
    }

private:
    struct Node {
        std::string key;
        Entry value;
        std::size_t bytes;
    };
    using Iterator = std::list<Node>::iterator;
    void evict(Iterator it) {
        bytes_ -= it->bytes;
        paths_.erase(it->key);
        lru_.erase(it);
    }
    std::optional<Entry> lookup(const std::string& key) {
        const auto found = paths_.find(key);
        if (found == paths_.end()) return std::nullopt;
        const auto it = found->second;
        if (it->value.expires_at <= std::chrono::steady_clock::now()) {
            evict(it);
            return std::nullopt;
        }
        lru_.splice(lru_.end(), lru_, it);
        return it->value;
    }

    const std::size_t entry_limit_, byte_limit_;
    std::size_t bytes_ = 0;
    std::mutex mutex_;
    std::condition_variable ready_;
    std::list<Node> lru_;
    std::unordered_map<std::string, Iterator> paths_;
    std::unordered_set<std::string> pending_;
};
