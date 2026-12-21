#include <catch2/matchers/catch_matchers_string.hpp>
#include "test_helpers.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "infrastructure/storage/GarbageCollector.hpp"
#include "modules/drive/FileManager.hpp"
#include <catch2/catch_test_macros.hpp>
#include <algorithm>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <thread>

namespace {
using namespace std::chrono_literals;

void require_lab(DatabasePool& pool) {
    auto conn = pool.acquire_connection();
    pqxx::read_transaction tx(*conn);
    REQUIRE(tx.exec("SELECT current_database()").one_field().as<std::string>() == "nanika_transfer_lab");
}

uint64_t create_account(DatabasePool& pool) {
    require_lab(pool);
    auto conn = pool.acquire_connection();
    pqxx::work tx(*conn);
    auto id = tx.exec("INSERT INTO users(username,email,is_email_verified) "
                      "VALUES('lab-'||gen_random_uuid(),gen_random_uuid()||'@example.invalid',true) RETURNING id")
                      .one_field().as<uint64_t>();
    tx.commit();
    return id;
}
}

TEST_CASE("Physical ENOSPC, resume and duplicate acknowledgements", "[.disk_lab]") {
    DatabasePool pool(2,get_secure_conn_string());
    const auto user = create_account(pool);
    FileManager manager(pool);
    // The test runner mounts its own empty 10 MiB tmpfs at this location.
    const std::filesystem::path path("/fault");
    REQUIRE(std::filesystem::space(path).capacity==10*1024*1024);
    REQUIRE(std::filesystem::is_empty(path));
    FileChunker chunker(path.string());
    const std::string part(FileChunker::MAX_CHUNK_SIZE,'a'), tail(part.size(),'b');
    std::ofstream(path/"filler",std::ios::binary).write(part.data(),part.size());
    const auto id=manager.init_upload(user,std::nullopt,"cipher","hash","fdk",part.size()*2,2);
    REQUIRE_FALSE(manager.store_local_chunk(id,user,0,part,chunker));
    REQUIRE_FALSE(manager.store_local_chunk(id,user,0,part,chunker));
    REQUIRE_THROWS_WITH(manager.store_local_chunk(id,user,0,tail,chunker),"CHUNK_CONTENT_CONFLICT");
    REQUIRE_THROWS_WITH(manager.store_local_chunk(id,user,1,tail,chunker),"STORAGE_FULL");
    REQUIRE(manager.get_uploaded_chunks(id,user)==std::vector<int>{0});
    std::filesystem::remove(path/"filler");
    REQUIRE(manager.store_local_chunk(id,user,1,tail,chunker));
    REQUIRE(chunker.read_entire_file(id)==part+tail);
}

TEST_CASE("Live database outage and reconnect", "[.outage_lab]") {
    DatabasePool pool(2,get_secure_conn_string(),300);
    require_lab(pool);
    int failures=0, recovered=0;
    std::cout << "ready-for-outage" << std::endl;
    for (int i=0;i<150 && recovered<10;i++) {
        try {
            auto conn=pool.acquire_connection();
            pqxx::read_transaction tx(*conn);
            tx.exec("SELECT 1").one_field();
            if (failures) ++recovered;
        } catch(const std::exception&) {
            ++failures;
            recovered=0;
        }
        std::this_thread::sleep_for(100ms);
    }
    std::cout << "failures=" << failures << " recovered=" << recovered << std::endl;
    CHECK(failures>0);
    CHECK(recovered==10);
    CHECK(pool.get_available_count()==2);
    CHECK(pool.get_timeout_count()==0);
}

TEST_CASE("Repeated upload, interruption and orphan collection", "[.transfer_soak]") {
    DatabasePool pool(3,get_secure_conn_string());
    const auto user=create_account(pool);
    FileManager manager(pool);
    const auto dir=std::filesystem::temp_directory_path()/("drive-soak-"+std::to_string(user));
    REQUIRE(std::filesystem::create_directory(dir));
    FileChunker store(dir.string());
    GarbageCollector gc(pool,&store);
    const std::string data(32768,'z');
    const auto end=std::chrono::steady_clock::now()+180s;
    int cycles=0;
    while (std::chrono::steady_clock::now()<end) {
        const auto id=manager.init_upload(user,std::nullopt,"cipher",std::to_string(cycles),"fdk",data.size(),1);
        if (cycles%5==0) {
            REQUIRE(store.write_chunk(id,0,data)); // simulate crash before recording ACK
            REQUIRE(manager.get_uploaded_chunks(id,user).empty());
            manager.cancel_pending_local_upload(id,user,store);
        } else {
            REQUIRE(manager.store_local_chunk(id,user,0,data,store));
            REQUIRE(store.read_entire_file(id)==data);
            manager.delete_file(id,user);
            manager.hard_delete_file(id,user,&store);
        }
        if (cycles%50==0) {
            REQUIRE(store.write_chunk(9000000000ULL,0,data));
            gc.run_cleanup();
            REQUIRE(store.snapshot_canonical_files().empty());
        }
        ++cycles;
        std::this_thread::sleep_for(100ms);
    }
    gc.run_cleanup();
    CHECK(store.snapshot_canonical_files().empty());
    CHECK(pool.get_timeout_count()==0);
    CHECK(pool.get_available_count()==3);
    auto conn=pool.acquire_connection();
    pqxx::work tx(*conn);
    CHECK(tx.exec("SELECT used_storage_bytes=0 AND file_count=0 FROM users WHERE id=$1",
                  pqxx::params{user}).one_field().as<bool>());
    tx.exec("DELETE FROM users WHERE id=$1",pqxx::params{user});
    tx.commit();
    std::filesystem::remove(dir / ".nanika-writers");
    std::filesystem::remove(dir);
    std::cout << "soak cycles=" << cycles << " duration_s=180" << std::endl;
}
