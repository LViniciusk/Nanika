#ifdef __linux__
#include "test_helpers.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "infrastructure/storage/GarbageCollector.hpp"
#include "modules/drive/FileManager.hpp"
#include <catch2/catch_test_macros.hpp>
#include <catch2/matchers/catch_matchers_string.hpp>
#include <algorithm>
#include <chrono>
#include <csignal>
#include <filesystem>
#include <future>
#include <iostream>
#include <sys/resource.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>

namespace {
using namespace std::chrono_literals;
using Clock = std::chrono::steady_clock;
constexpr size_t block = FileChunker::MAX_CHUNK_SIZE;
constexpr auto root = "/tmp/nanika-replica-lab";

uint64_t replica_user(DatabasePool& pool) {
    auto conn = pool.acquire_connection();
    pqxx::work tx(*conn);
    REQUIRE(tx.exec("SELECT current_database()").one_field().as<std::string>() == "nanika_replica_lab");
    const auto id = tx.exec("INSERT INTO users(username,email) VALUES('replica-'||gen_random_uuid(),"
                            "gen_random_uuid()||'@example.invalid') RETURNING id")
                        .one_field()
                        .as<uint64_t>();
    tx.commit();
    return id;
}

enum class Exit { ok = 0, conflict = 10, rejected = 11, failure = 12, half_write = 13, lost_reply = 14 };

// Only the parent owns the inherited PostgreSQL sessions. Each child uses
// a fresh connection and _exit so it never flushes the parent's sockets.
class Writer {
    pid_t pid;

  public:
    Writer(int id, uint64_t user, char fill, Exit crash = Exit::ok) : pid(::fork()) {
        if (pid < 0) throw std::runtime_error("fork failed");
        if (pid != 0) return;
        try {
            DatabasePool pool(1, get_secure_conn_string());
            FileManager manager(pool);
            FileChunker storage(root);
            const std::string data(block, fill);
            if (crash == Exit::half_write) {
                ::signal(SIGXFSZ, SIG_DFL);
                const rlimit limit{block / 2, block / 2};
                if (::setrlimit(RLIMIT_FSIZE, &limit) < 0) ::_exit(int(Exit::failure));
            }
            manager.store_local_chunk(id, user, 0, data, storage);
            if (crash == Exit::lost_reply) ::kill(::getpid(), SIGKILL);
            ::_exit(int(Exit::ok));
        } catch (const std::exception& e) {
            const std::string_view message = e.what();
            if (message == "CHUNK_CONTENT_CONFLICT" || message == "UPLOAD_ALREADY_COMPLETE")
                ::_exit(int(Exit::conflict));
            if (message == "NOT_FOUND") ::_exit(int(Exit::rejected));
            ::_exit(int(Exit::failure));
        }
    }
    Writer(const Writer&) = delete;
    ~Writer() {
        if (pid > 0) {
            ::kill(pid, SIGKILL);
            while (::waitpid(pid, nullptr, 0) < 0 && errno == EINTR) {
            }
        }
    }
    int finish(bool interrupt = false) {
        if (interrupt) ::kill(pid, SIGKILL);
        int status = 0;
        auto end = Clock::now() + 10s;
        while (Clock::now() < end) {
            const auto result = ::waitpid(pid, &status, WNOHANG);
            if (result == pid) {
                pid = -1;
                return WIFSIGNALED(status) ? -WTERMSIG(status) : WEXITSTATUS(status);
            }
            if (result < 0 && errno != EINTR) throw std::runtime_error("waitpid failed");
            std::this_thread::sleep_for(5ms);
        }
        throw std::runtime_error("writer timeout");
    }
};

bool waiting_for_ack(DatabasePool& pool, std::string pattern = "%INSERT INTO file_chunks%") {
    auto conn = pool.acquire_connection();
    pqxx::nontransaction tx(*conn);
    const auto end = Clock::now() + 5s;
    while (Clock::now() < end) {
        if (tx.exec("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() "
                    "AND wait_event='advisory' AND query ILIKE $1)", pqxx::params{pattern})
                .one_field()
                .as<bool>())
            return true;
        std::this_thread::sleep_for(5ms);
    }
    return false;
}
} // namespace

TEST_CASE("Replica race and interrupted Drive uploads", "[.replica_race]") {
    DatabasePool pool(3, get_secure_conn_string());
    const auto user = replica_user(pool);
    FileManager files(pool);
    FileChunker storage(root);
    auto conn = pool.acquire_connection();
    {
        pqxx::work tx(*conn);
        tx.exec(R"(
            CREATE FUNCTION qa_before_ack() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                PERFORM pg_advisory_xact_lock(1717,4411);
                RETURN NEW;
            END;
            $$;
            CREATE TRIGGER qa_gate BEFORE INSERT ON file_chunks FOR EACH ROW EXECUTE FUNCTION qa_before_ack();
        )");
        tx.commit();
    }
    const std::string expected(block, 'a');
    for (int attempt = 0; attempt < 5; ++attempt) {
        const int id = files.init_upload(user, std::nullopt, "cipher", "race" + std::to_string(attempt), "key",
                                         block + 1, 2);
        pqxx::work gate(*conn);
        gate.exec("SELECT pg_advisory_xact_lock(1717,4411)");
        Writer first(id, user, 'a');
        REQUIRE(waiting_for_ack(pool));
        Writer second(id, user, 'b');
        const auto until = Clock::now() + 300ms;
        while (Clock::now() < until && storage.read_file_portion(id, 0, 1) == "a")
            std::this_thread::sleep_for(5ms);
        gate.commit();
        CHECK(first.finish() == int(Exit::ok));
        CHECK(second.finish() == int(Exit::conflict));
        REQUIRE(files.get_uploaded_chunks(id, user) == std::vector<int>{0});
        CHECK(bool(storage.read_file_portion(id, 0, block) == expected));
        REQUIRE(files.store_local_chunk(id, user, 1, "x", storage));
        CHECK(bool(storage.read_entire_file(id) == expected + "x"));
    }
    const auto cancelled = files.init_upload(user, std::nullopt, "cipher", "interrupted", "key", block + 1, 2);
    {
        pqxx::work gate(*conn);
        gate.exec("SELECT pg_advisory_xact_lock(1717,4411)");
        Writer first(cancelled, user, 'a');
        REQUIRE(waiting_for_ack(pool));
        Writer retry(cancelled, user, 'a');
        auto outcome = std::async(std::launch::async,
                                  [&]() { files.cancel_pending_local_upload(cancelled, user, storage); });
        CHECK(outcome.wait_for(100ms) == std::future_status::timeout);
        gate.commit();
        REQUIRE(first.finish() == int(Exit::ok));
        const auto repeated = retry.finish();
        CHECK((repeated == int(Exit::ok) || repeated == int(Exit::rejected)));
        outcome.get();
        CHECK_FALSE(storage.try_get_file_size(cancelled));
        CHECK(Writer(cancelled, user, 'a').finish() == int(Exit::rejected));
    }
    const auto missing = files.init_upload(user, std::nullopt, "cipher", "missing", "key", block + 1, 2);
    REQUIRE(Writer(missing, user, 'a').finish() == int(Exit::ok));
    std::filesystem::resize_file(std::filesystem::path(root) / (std::to_string(missing) + ".dat"), block / 2);
    REQUIRE_THROWS_WITH(files.store_local_chunk(missing, user, 1, "x", storage), "CHUNK_WRITE_FAILED");
    CHECK(storage.get_file_size(missing) == block / 2);
    storage.delete_file(missing);
    REQUIRE_THROWS_WITH(files.store_local_chunk(missing, user, 1, "x", storage), "CHUNK_WRITE_FAILED");
    CHECK(files.get_uploaded_chunks(missing, user) == std::vector<int>{0});
    files.cancel_pending_local_upload(missing, user, storage);

    const auto during = files.init_upload(user, std::nullopt, "cipher", "physical", "key", block, 1);
    CHECK(Writer(during, user, 'b', Exit::half_write).finish() == -SIGXFSZ);
    CHECK(storage.get_file_size(during) == block / 2);
    CHECK(files.get_uploaded_chunks(during, user).empty());
    REQUIRE(Writer(during, user, 'a').finish() == int(Exit::ok));
    CHECK(bool(storage.read_entire_file(during) == expected));

    const auto before = files.init_upload(user, std::nullopt, "cipher", "pending", "key", block, 1);
    {
        pqxx::work gate(*conn);
        gate.exec("SELECT pg_advisory_xact_lock(1717,4411)");
        Writer interrupted(before, user, 'b');
        REQUIRE(waiting_for_ack(pool));
        REQUIRE(interrupted.finish(true) == -SIGKILL);
        gate.commit();
    }
    CHECK(files.get_uploaded_chunks(before, user).empty());
    REQUIRE(Writer(before, user, 'a').finish() == int(Exit::ok));
    CHECK(bool(storage.read_entire_file(before) == expected));

    const auto after = files.init_upload(user, std::nullopt, "cipher", "response", "key", block, 1);
    REQUIRE(Writer(after, user, 'a', Exit::lost_reply).finish() == -SIGKILL);
    REQUIRE(Writer(after, user, 'a').finish() == int(Exit::ok));
    CHECK(Writer(after, user, 'b').finish() == int(Exit::conflict));
    CHECK(bool(storage.read_entire_file(after) == expected));
    // Suspend PostgreSQL *during* COMMIT, then kill the request process.
    // Kernel locks are gone but the previous receipt is not yet visible.
    {
        pqxx::work ddl(*conn);
        ddl.exec("DROP TRIGGER qa_gate ON file_chunks; "
                 "CREATE CONSTRAINT TRIGGER qa_gate AFTER INSERT ON file_chunks "
                 "DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qa_before_ack()");
        ddl.commit();
    }
    const auto committing = files.init_upload(user, std::nullopt, "cipher", "commit", "key", block, 1);
    {
        pqxx::work gate(*conn);
        gate.exec("SELECT pg_advisory_xact_lock(1717,4411)");
        Writer first(committing, user, 'a');
        REQUIRE(waiting_for_ack(pool, "COMMIT%"));
        REQUIRE(first.finish(true) == -SIGKILL);
        Writer other(committing, user, 'b');
        CHECK(waiting_for_ack(pool, "SELECT pg_advisory_xact_lock%"));
        CHECK(bool(storage.read_entire_file(committing) == expected));
        gate.commit();
        CHECK(other.finish() == int(Exit::conflict));
        CHECK(bool(storage.read_entire_file(committing) == expected));
    }
    pqxx::work tx(*conn);
    const auto counters = tx.exec("SELECT count(*),sum(uploaded_chunks_count),bool_and(is_upload_complete) "
                                  "FROM files WHERE user_id=$1",
                                  pqxx::params{user})
                              .one_row();
    CHECK(counters[0].as<int>() == 9);
    CHECK(counters[1].as<int>() == 14);
    CHECK(counters[2].as<bool>());
    tx.exec("DROP TRIGGER qa_gate ON file_chunks; DROP FUNCTION qa_before_ack()");
    tx.commit();
}

TEST_CASE("Replica write cost with durable acknowledgements", "[.replica_cost]") {
    DatabasePool pool(4, get_secure_conn_string());
    const auto user = replica_user(pool);
    FileManager files(pool);
    FileChunker storage(root), other(root);
    const std::string payload(block, 'z');
    for (const int workers : {1, 2}) {
        std::vector<double> samples, chunks;
        for (int run = 0; run < 6; ++run) {
            const int id = files.init_upload(user, std::nullopt, "cipher", "cost", "key", 16 * block, 16);
            const auto begin = Clock::now();
            auto send = [&](int index, FileChunker& disk) {
                const auto start = Clock::now();
                files.store_local_chunk(id, user, index, payload, disk);
                return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
            };
            for (int i = 0; i < 16; i += workers) {
                std::future<double> second;
                if (workers == 2) second = std::async(std::launch::async, send, i + 1, std::ref(other));
                const auto first = send(i, storage);
                if (run) chunks.push_back(first);
                if (second.valid()) {
                    const auto time = second.get();
                    if (run) chunks.push_back(time);
                }
            }
            if (run) samples.push_back(std::chrono::duration<double, std::milli>(Clock::now() - begin).count());
            CHECK(files.can_user_download(id, user));
            {
                auto conn = pool.acquire_connection();
                pqxx::read_transaction tx(*conn);
                CHECK(tx.exec("SELECT count(*) FROM file_chunks WHERE file_id=$1", pqxx::params{id})
                          .one_field()
                          .as<int>() == 16);
            }
            CHECK(storage.get_file_size(id) == 16 * block);
            for (int i = 0; i < 16; ++i) CHECK(bool(storage.read_file_portion(id, block * i, block) == payload));
            files.delete_file(id, user);
            files.hard_delete_file(id, user, &storage);
        }
        std::sort(samples.begin(), samples.end());
        std::sort(chunks.begin(), chunks.end());
        std::cout << "writers=" << workers << " median_64MiB_ms=" << samples[2]
                  << " chunk_p50_ms=" << chunks[chunks.size() / 2]
                  << " chunk_p95_ms=" << chunks[(chunks.size() * 95 / 100) - 1] << std::endl;
    }
    CHECK(pool.get_timeout_count() == 0);
}
#endif
