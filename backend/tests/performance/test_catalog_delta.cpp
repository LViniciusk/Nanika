#include "test_helpers.hpp"
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FileManager.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/drive/catalog_mutations.hpp"
#include <catch2/catch_test_macros.hpp>
#include <algorithm>
#include <chrono>
#include <future>
#include <iostream>
#include <set>

// Opt-in, fresh single-user lab. pg_stat_statements must be preloaded and
// installed in schema bench. Only aggregate counters leave the database.
namespace {
using Clock = std::chrono::steady_clock;
double ms(Clock::time_point start) {
    return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
}
struct Stats {
    int64_t calls;
    double lock_ms;
};
Stats stats(DatabasePool& pool) {
    auto conn = pool.acquire_connection();
    pqxx::nontransaction tx(*conn);
    const auto row = tx.exec(R"(
        SELECT coalesce(sum(calls),0),
               coalesce(sum(total_exec_time) FILTER (WHERE query LIKE 'SELECT pg_advisory_xact_lock%'),0)
        FROM bench.pg_stat_statements
        WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND toplevel AND query NOT LIKE '%pg_stat_statements%'
    )").one_row();
    return {row[0].as<int64_t>(),row[1].as<double>()};
}

std::string move_body(int target, int start, int count) {
    std::string body = R"({"action":"move","target":)" + std::to_string(target) + R"(,"items":[)";
    for (int i=0; i<count; ++i) {
        if (i) body += ',';
        body += R"({"kind":"file","previous_encrypted_name":"cipher","id":)" +
                std::to_string(start+i) + "}";
    }
    return body + "]}";
}

void measure_moves(DatabasePool& pool, int count, int workers) {
    constexpr int rounds = 12;
    const auto initial = stats(pool);
    std::vector<std::future<std::vector<double>>> work;
    for (int w=0; w<workers; ++w) {
        work.push_back(std::async(std::launch::async, [&, w] {
            std::vector<double> result;
            for (int i=0; i<rounds; ++i) {
                const auto payload = move_body(i%2 ? 1 : 2, 1+w*count, count);
                const auto start = Clock::now();
                const auto res = nanika::drive::mutate_batch(pool, 1, payload);
                result.push_back(ms(start));
                if (res.code != 200) throw std::runtime_error("move failed");
                const auto parsed = crow::json::load(res.body);
                if (parsed["items"].size() != static_cast<size_t>(count))
                    throw std::runtime_error("short move");
            }
            return result;
        }));
    }
    std::vector<double> samples;
    for (auto& worker : work) {
        const auto part = worker.get();
        samples.insert(samples.end(),part.begin(),part.end());
    }
    const auto final = stats(pool);
    std::sort(samples.begin(),samples.end());
    std::cout << "move items=" << count << " workers=" << workers << " samples=" << samples.size()
              << " statements=" << double(final.calls-initial.calls)/samples.size()
              << " mean_lock_ms=" << (final.lock_ms-initial.lock_ms)/samples.size()
              << " median_ms=" << (samples[samples.size()/2-1]+samples[samples.size()/2])/2
              << " p95_ms=" << samples[samples.size()*95/100] << std::endl;
}
} // namespace

TEST_CASE("Batch moves and catalog synchronization", "[.catalog_delta]") {
    DatabasePool pool(4, get_secure_conn_string());
    const int rows = std::getenv("NANIKA_MILLION_ROWS") ? 1000000 : 100000;
    {
        auto conn=pool.acquire_connection();
        pqxx::work tx(*conn);
        REQUIRE(tx.exec("SELECT current_database()").one_field().as<std::string>()=="nanika_catalog_lab");
        REQUIRE(tx.exec("SELECT 1 FROM users LIMIT 1").empty());
        REQUIRE(tx.exec("INSERT INTO users(username,email,is_email_verified) VALUES ('scale','scale@example.invalid',true) RETURNING id").one_field().as<int>()==1);
        tx.exec("INSERT INTO folders(user_id,encrypted_name,name_hash) "
                "SELECT 1,'directory','d'||i FROM generate_series(1,10000) i");
        tx.exec("INSERT INTO files(user_id,folder_id,encrypted_name,name_hash,encrypted_fdk,"
                "size_bytes,is_upload_complete,total_chunks) SELECT 1,1,'cipher','f'||i,repeat('k',100),"
                "100,true,1 FROM generate_series(1,$1::int) i",pqxx::params{rows});
        tx.exec("ANALYZE files");
        tx.exec("ANALYZE folders");
        tx.commit();
    }
    measure_moves(pool, 10, 1);
    measure_moves(pool, 100, 1);
    measure_moves(pool, 100, 2);
    MockEmailService email;
    AuthService auth(std::string(64,'a'),std::string(64,'b'),&email);
    FolderManager folders(pool);
    FileManager files(pool);
    ApiRouter router(pool, auth, folders, &files);
    const auto token = auth.generate_token(1);
    auto fetch = [&](const std::string& query) {
        crow::request req;
        req.url="/tree?file_limit=500&"+query;
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization","Bearer "+token);
        auto response = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(response.code==200);
        return response.body;
    };
    for (const int count : {501,10000}) {
        const std::string base = crow::json::load(fetch(""))["revision"].s();
        {
            auto conn=pool.acquire_connection();
            pqxx::work tx(*conn);
            REQUIRE(tx.exec("UPDATE files SET encrypted_name=encrypted_name||'x' "
                            "WHERE user_id=1 AND id<=$1",pqxx::params{count}).affected_rows()==count);
            tx.commit();
        }
        std::string query="since="+base;
        std::set<int> changed;
        std::size_t pages=0, bytes=0;
        bool delta=false;
        const auto start=Clock::now();
        for (;;) {
            const auto body=fetch(query);
            const auto data=crow::json::load(body);
            bytes+=body.size();
            REQUIRE(++pages<=static_cast<size_t>(rows/500+1));
            if (pages==1) delta=data.has("delta");
            REQUIRE(data.has("delta")==delta);
            for (const auto& file : data["files"]) {
                const int id=file["id"].i();
                if (id<=count && std::string(file["encrypted_name"].s()).ends_with('x')) changed.insert(id);
            }
            if (!data["has_more"].b()) break;
            if (delta) query="since="+base+"&until="+std::string(data["revision"].s())+
                             "&after_change="+std::string(data["delta_cursor"].s());
            else query="include_folders=false&after_id="+std::to_string(data["files"][data["files"].size()-1]["id"].u());
        }
        const auto elapsed=ms(start);
        CHECK(changed.size()==static_cast<size_t>(count));
        std::cout << "sync rows=" << rows << " changes=" << count << " delta=" << delta
                  << " pages=" << pages << " bytes=" << bytes << " elapsed_ms=" << elapsed << std::endl;
    }
    // Resolve a real conflict and restore a row near the end of the index.
    // Scope cursors must find it without walking the previous pages.
    const auto start=Clock::now();
    const auto current=crow::json::load(fetch("folder_scope=1&after_id="+std::to_string(rows-1)));
    REQUIRE(current["files"].size()==1);
    REQUIRE(current["files"][0]["id"].i()==rows);
    const auto destination=folders.create_folder(1,2,"name-in-use","f"+std::to_string(rows));
    CHECK(destination>0);
    CHECK(nanika::drive::mutate_batch(pool,1,move_body(2,rows,1)).code==409);
    const std::string before=crow::json::load(fetch(""))["revision"].s();
    files.delete_file(rows,1);
    const auto removed=crow::json::load(fetch("since="+before));
    REQUIRE(removed["changed_files"].size()==1);
    CHECK(removed["changed_files"][0].i()==rows);
    CHECK(removed["files"].size()==0);
    files.restore_file(rows,1);
    const auto restored=crow::json::load(fetch("since="+std::string(removed["revision"].s())));
    REQUIRE(restored["files"].size()==1);
    CHECK(restored["files"][0]["folder_id"].i()==1);
    CHECK(restored["files"][0]["id"].i()==rows);
    std::cout << "late_row lookup_conflict_trash_restore_ms=" << ms(start) << std::endl;
    CHECK(pool.get_timeout_count()==0);
}
