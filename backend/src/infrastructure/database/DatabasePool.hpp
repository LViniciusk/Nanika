#pragma once

#include <pqxx/pqxx>
#include <queue>
#include <mutex>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <string>

class DatabasePool {
public:
    class ConnectionWrapper {
    public:
        ConnectionWrapper(DatabasePool* pool, std::unique_ptr<pqxx::connection> conn);
        ~ConnectionWrapper();

        ConnectionWrapper(const ConnectionWrapper&) = delete;
        ConnectionWrapper& operator=(const ConnectionWrapper&) = delete;

        ConnectionWrapper(ConnectionWrapper&& other) noexcept;
        ConnectionWrapper& operator=(ConnectionWrapper&& other) noexcept;

        pqxx::connection& operator*();
        pqxx::connection* operator->();

        bool is_valid() const;

    private:
        DatabasePool* pool_;
        std::unique_ptr<pqxx::connection> conn_;
    };

    explicit DatabasePool(size_t pool_size, const std::string& conn_str = "",
                          int acquire_timeout_ms = 5000);
    ~DatabasePool();

    ConnectionWrapper acquire_connection();
    size_t get_available_count() const;
    uint64_t get_acquire_count() const;
    uint64_t get_timeout_count() const;
    uint64_t get_wait_time_us() const;
    void close_all_connections();

private:
    friend class ConnectionWrapper;

    void release_connection(std::unique_ptr<pqxx::connection> conn);

    mutable std::mutex mutex_;
    std::condition_variable condition_;
    std::queue<std::unique_ptr<pqxx::connection>> connections_;
    std::string connection_string_;
    std::chrono::milliseconds acquire_timeout_{5000};
    std::atomic<bool> is_shutting_down_{false};
    std::atomic<uint64_t> acquire_count_{0};
    std::atomic<uint64_t> timeout_count_{0};
    std::atomic<uint64_t> wait_time_us_{0};
};
