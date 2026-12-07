#include "observability/Telemetry.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include <stdexcept>




DatabasePool::ConnectionWrapper::ConnectionWrapper(
    DatabasePool* pool, std::unique_ptr<pqxx::connection> conn)
    : pool_(pool), conn_(std::move(conn)) {}

DatabasePool::ConnectionWrapper::~ConnectionWrapper() {
    if (pool_) {
        pool_->release_connection(std::move(conn_));
    }
}

DatabasePool::ConnectionWrapper::ConnectionWrapper(ConnectionWrapper&& other) noexcept
    : pool_(other.pool_), conn_(std::move(other.conn_)) {
    other.pool_ = nullptr;
}

DatabasePool::ConnectionWrapper&
DatabasePool::ConnectionWrapper::operator=(ConnectionWrapper&& other) noexcept {
    if (this != &other) {
        if (pool_ && conn_) {
            pool_->release_connection(std::move(conn_));
        }
        pool_ = other.pool_;
        conn_ = std::move(other.conn_);
        other.pool_ = nullptr;
    }
    return *this;
}

pqxx::connection& DatabasePool::ConnectionWrapper::operator*() {
    return *conn_;
}

pqxx::connection* DatabasePool::ConnectionWrapper::operator->() {
    return conn_.get();
}

bool DatabasePool::ConnectionWrapper::is_valid() const {
    return conn_ != nullptr;
}




DatabasePool::DatabasePool(size_t pool_size, const std::string& conn_str,
                           int acquire_timeout_ms)
    : connection_string_(conn_str),
      acquire_timeout_(acquire_timeout_ms > 0 ? acquire_timeout_ms : 5000) {
    for (size_t i = 0; i < pool_size; ++i) {
        std::unique_ptr<pqxx::connection> conn;
        if (!connection_string_.empty()) {
            conn = std::make_unique<pqxx::connection>(connection_string_);
        }
        connections_.push(std::move(conn));
    }
}

DatabasePool::~DatabasePool() {
    close_all_connections();
}

DatabasePool::ConnectionWrapper DatabasePool::acquire_connection() {
    std::unique_ptr<pqxx::connection> conn;
    const auto pool_started = NanikaTelemetry::Clock::now();

    {
        std::unique_lock<std::mutex> lock(mutex_);

        if (is_shutting_down_) {
            throw std::runtime_error("SERVER_IS_SHUTTING_DOWN");
        }

        // Bloqueia a thread atual caso não haja conexões disponíveis no pool.
        // O timeout evita que uma requisição fique presa para sempre se uma
        // conexão vazar ou o banco ficar indisponível.
        const auto wait_started = std::chrono::steady_clock::now();
        const bool available = condition_.wait_for(
            lock, acquire_timeout_,
            [this]() { return !connections_.empty() || is_shutting_down_.load(); });
        wait_time_us_.fetch_add(
            static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::microseconds>(
                std::chrono::steady_clock::now() - wait_started).count()),
            std::memory_order_relaxed);

        if (!available) {
            timeout_count_.fetch_add(1, std::memory_order_relaxed);
            lock.unlock();
            NanikaTelemetry::observe("postgres_pool_wait", "timeout", pool_started);
            throw std::runtime_error("DATABASE_POOL_TIMEOUT");
        }

        if (is_shutting_down_) {
            throw std::runtime_error("SERVER_IS_SHUTTING_DOWN");
        }

        conn = std::move(connections_.front());
        connections_.pop();
        acquire_count_.fetch_add(1, std::memory_order_relaxed);
    }
    NanikaTelemetry::observe("postgres_pool_wait", "acquired", pool_started);

    try {
        if (conn && !conn->is_open()) {
            if (connection_string_.empty()) {
                throw std::runtime_error("DATABASE_OFFLINE");
            }

            conn = std::make_unique<pqxx::connection>(connection_string_);
        }

        if (!conn && !connection_string_.empty()) {
            conn = std::make_unique<pqxx::connection>(connection_string_);
        }
    } catch (...) {
        release_connection(std::move(conn));
        throw std::runtime_error("DATABASE_OFFLINE");
    }

    {
        std::unique_lock<std::mutex> lock(mutex_);
        if (is_shutting_down_) {
            lock.unlock();
            if (conn && conn->is_open()) {
                conn->close();
            }
            throw std::runtime_error("SERVER_IS_SHUTTING_DOWN");
        }

        return ConnectionWrapper(this, std::move(conn));
    }
}

size_t DatabasePool::get_available_count() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return connections_.size();
}

uint64_t DatabasePool::get_acquire_count() const {
    return acquire_count_.load(std::memory_order_relaxed);
}

uint64_t DatabasePool::get_timeout_count() const {
    return timeout_count_.load(std::memory_order_relaxed);
}

uint64_t DatabasePool::get_wait_time_us() const {
    return wait_time_us_.load(std::memory_order_relaxed);
}

void DatabasePool::release_connection(std::unique_ptr<pqxx::connection> conn) {
    {
        std::lock_guard<std::mutex> lock(mutex_);

        if (is_shutting_down_) {
            if (conn && conn->is_open()) {
                conn->close();
            }
            return;
        }

        connections_.push(std::move(conn));
    }
    // Notifica uma das threads que estava esperando por uma conexão
    condition_.notify_one();
}

void DatabasePool::close_all_connections() {
    std::lock_guard<std::mutex> lock(mutex_);
    is_shutting_down_ = true;

    while (!connections_.empty()) {
        auto conn = std::move(connections_.front());
        connections_.pop();

        if (conn && conn->is_open()) {
            conn->close();
        }
    }

    condition_.notify_all();
}
