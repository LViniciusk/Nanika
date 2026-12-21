#include "test_helpers.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include <catch2/catch_test_macros.hpp>
#include <algorithm>
#include <chrono>
#include <future>
#include <iostream>

// Explicitly opt in. Only read synthetic data, never write to the target.
TEST_CASE("Catalog pool under contention", "[.catalog_scale]") {
    using Clock = std::chrono::steady_clock;
    using Micros = std::chrono::microseconds;
    const auto connection = get_secure_conn_string();
    for (size_t size : {2, 4, 8}) {
        DatabasePool pool(size,connection);
        {
            auto conn = pool.acquire_connection();
            pqxx::read_transaction tx(*conn);
            const auto db = tx.exec("SELECT current_database()").one_field().as<std::string>();
            REQUIRE((db == "nanika_scale_100000" || db == "nanika_scale_1000000"));
            REQUIRE(tx.exec("SELECT username FROM users WHERE id=1").one_field().as<std::string>() == "scale");
        }
        std::vector<std::future<std::vector<long long>>> jobs;
        const auto start = Clock::now();
        for (int worker = 0; worker < 8; ++worker) {
            jobs.push_back(std::async(std::launch::async, [&pool] {
                std::vector<long long> waits;
                for (int iter = 0; iter < 15; ++iter) {
                    const auto before = Clock::now();
                    auto conn = pool.acquire_connection();
                    waits.push_back(std::chrono::duration_cast<Micros>(Clock::now()-before).count());
                    pqxx::read_transaction tx(*conn);
                    const auto rows = tx.exec(
                        "SELECT id, encrypted_name FROM files WHERE user_id=1 AND folder_id=9721 "
                        "AND is_upload_complete AND deleted_at IS NULL AND NOT is_hidden ORDER BY id LIMIT 100");
                    if (rows.empty()) throw std::runtime_error("Incomplete scale fixture");
                    tx.commit();
                }
                return waits;
            }));
        }
        std::vector<long long> waits;
        for (auto& future : jobs) {
            const auto part = future.get();
            waits.insert(waits.end(),part.begin(),part.end());
        }
        const auto us = std::chrono::duration_cast<Micros>(Clock::now()-start).count();
        std::sort(waits.begin(),waits.end());
        std::cout << "pool=" << size << " operations=" << waits.size() << " total_us=" << us
                  << " p95_wait_us=" << waits[waits.size()*95/100]
                  << " max_wait_us=" << waits.back() << " timeouts=" << pool.get_timeout_count() << '\n';
        CHECK(pool.get_available_count()==size);
        CHECK(pool.get_timeout_count()==0);
        CHECK(waits.size()==120);
    }
}
