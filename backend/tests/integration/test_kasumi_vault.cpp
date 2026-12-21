#include <catch2/catch_test_macros.hpp>
#include <catch2/matchers/catch_matchers.hpp>
#include "modules/kasumi/KasumiVaultService.hpp"
#include "app/DeploymentConfig.hpp"
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/drive/FileManager.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/auth/AuthService.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "test_helpers.hpp"

#include <crow_all.h>
#include <nlohmann/json.hpp>
#include <openssl/bio.h>
#include <openssl/evp.h>
#include <openssl/pem.h>

#include <atomic>
#include <condition_variable>
#include <future>
#include <iostream>
#include <thread>
#include <filesystem>
#include <fstream>
#include <memory>
#include <string>
#include <vector>

namespace {

const std::string cacheable_object_name(64, 'a');

std::string generate_ephemeral_pkcs8_pem() {
    std::unique_ptr<EVP_PKEY_CTX, decltype(&EVP_PKEY_CTX_free)> ctx(
        EVP_PKEY_CTX_new_id(EVP_PKEY_RSA, nullptr), &EVP_PKEY_CTX_free);
    REQUIRE(ctx != nullptr);
    REQUIRE(EVP_PKEY_keygen_init(ctx.get()) > 0);
    REQUIRE(EVP_PKEY_CTX_set_rsa_keygen_bits(ctx.get(), 2048) > 0);

    EVP_PKEY* raw_pkey = nullptr;
    REQUIRE(EVP_PKEY_keygen(ctx.get(), &raw_pkey) > 0);
    std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)> pkey(raw_pkey, &EVP_PKEY_free);

    std::unique_ptr<BIO, decltype(&BIO_free_all)> bio(BIO_new(BIO_s_mem()), &BIO_free_all);
    REQUIRE(bio != nullptr);
    REQUIRE(PEM_write_bio_PKCS8PrivateKey(
        bio.get(), pkey.get(), nullptr, nullptr, 0, nullptr, nullptr) == 1);

    char* data = nullptr;
    const long len = BIO_get_mem_data(bio.get(), &data);
    REQUIRE(len > 0);
    return std::string(data, static_cast<size_t>(len));
}

struct TempSaJsonFile {
    std::filesystem::path path;

    explicit TempSaJsonFile() {
        path = std::filesystem::temp_directory_path() / "nanika_test_kasumi_sa.json";
        nlohmann::json sa = {
            {"type", "service_account"},
            {"project_id", "nanika-unit-test"},
            {"private_key_id", "key-1"},
            {"private_key", generate_ephemeral_pkcs8_pem()},
            {"client_email", "kasumi-test@nanika-unit-test.iam.gserviceaccount.com"},
            {"token_uri", "https://oauth2.googleapis.com/token"},
        };
        std::ofstream out(path, std::ios::binary | std::ios::trunc);
        out << sa.dump();
    }

    ~TempSaJsonFile() {
        std::error_code ec;
        std::filesystem::remove(path, ec);
    }
};

class MockKasumiVaultService : public KasumiVaultService {
public:
    MockKasumiVaultService(DatabasePool& pool, std::string sa_file)
        : KasumiVaultService(pool, std::move(sa_file)) {}

    std::atomic<int> token_calls{0};
    std::atomic<int> get_calls{0};
    mutable std::atomic<int> media_calls{0};
    bool partial_body = false;
    bool oversized_prefix = false;

protected:
    cpr::Response make_post_request(const std::string& url,
                                    const cpr::Payload&) const override {
        const_cast<MockKasumiVaultService*>(this)->token_calls.fetch_add(1);
        cpr::Response r;
        r.error = cpr::Error{};
        r.error.code = cpr::ErrorCode::OK;
        if (url == "https://oauth2.googleapis.com/token") {
            r.status_code = 200;
            r.text = R"({"access_token":"sa-mock-token-123","expires_in":3600,"token_type":"Bearer"})";
        } else {
            r.status_code = 404;
        }
        return r;
    }

    cpr::Response make_get_request(const std::string& url,
                                   const cpr::Header& headers,
                                   int,
                                   std::size_t max_body_bytes) const override {
        const_cast<MockKasumiVaultService*>(this)->get_calls.fetch_add(1);
        cpr::Response r;
        r.error = cpr::Error{};
        r.error.code = cpr::ErrorCode::OK;

        if (url.find("/drive/v3/files/1AbCDefGhIjkLmNoPqRsTuVwXyZ123456?") != std::string::npos) {
            r.status_code = 200;
            r.text = R"({"id":"1AbCDefGhIjkLmNoPqRsTuVwXyZ123456","name":"KasumiBackup","mimeType":"application/vnd.google-apps.folder","trashed":false})";
            return r;
        }
        if (url.find("/drive/v3/files/1AbCForbiddenFolder00000000000?") != std::string::npos) {
            r.status_code = 403;
            r.text = R"({"error":{"code":403}})";
            return r;
        }
        if (url.find("1AbCDefGhIjkLmNoPqRsTuVwXyZ123456") != std::string::npos &&
            url.find("name%20%3D%20%27historyns%27") != std::string::npos) {
            r.status_code = 200;
            r.text = R"({"files":[{"id":"folder_history_123","name":"historyns","mimeType":"application/vnd.google-apps.folder"}]})";
            return r;
        }
        if (url.find("folder_history_123") != std::string::npos &&
            url.find("name%20%3D%20%27headsns%27") != std::string::npos) {
            r.status_code = 200;
            r.text = R"({"files":[{"id":"folder_heads_123","name":"headsns","mimeType":"application/vnd.google-apps.folder"}]})";
            return r;
        }
        if (url.find("folder_heads_123") != std::string::npos &&
            url.find("trashed%20%3D%20false") != std::string::npos &&
            url.find("pageSize%3D1000") == std::string::npos &&
            url.find("pageSize=1000") != std::string::npos) {
            r.status_code = 200;
            r.text = R"({"files":[{"id":"head_obj_1","name":"abcd-ef01","mimeType":"application/octet-stream","size":"128"}]})";
            return r;
        }
        if (url.find("/drive/v3/files/head_obj_1?alt=media") != std::string::npos) {
            r.status_code = 200;
            r.text = "ENCRYPTED_KASUMI_BYTES";
            return r;
        }
        if (url.find("/drive/v3/files/cache_obj_1?alt=media") != std::string::npos) {
            ++media_calls;
            if (headers.count("Range")) {
                REQUIRE(max_body_bytes == 1048654);
                REQUIRE(headers.at("Range") == "bytes=0-1048653");
                r.status_code = 206;
                r.header["Content-Range"] = "bytes 0-1048653/2097152";
                r.text.assign(max_body_bytes + (oversized_prefix ? 1 : 0), 'X');
                return r;
            }
            r.status_code = 200;
            REQUIRE(max_body_bytes > 64 * 1024 * 1024);
            if (partial_body) r.error.code = cpr::ErrorCode::OPERATION_TIMEDOUT;
            r.text = "CIPHERTEXT";
            return r;
        }
        if (url.find("name%20%3D%20%27" + cacheable_object_name + "%27") != std::string::npos) {
            r.status_code = 200;
            r.text = nlohmann::json{{"files", nlohmann::json::array({{
                {"id", "cache_obj_1"}, {"name", cacheable_object_name},
                {"mimeType", "application/octet-stream"},
            }})}}.dump();
            return r;
        }
        r.status_code = 404;
        r.text = R"({"error":{"code":404}})";
        return r;
    }
};

std::string path_name(std::size_t i) {
    const auto suffix = std::to_string(i);
    return std::string(64 - suffix.size(), '0') + suffix;
}

// Simulate the Google metadata payload at the HTTP boundary without external I/O.
class CatalogDrive final : public MockKasumiVaultService {
public:
    using MockKasumiVaultService::MockKasumiVaultService;
    std::size_t total = 3000;
    mutable std::atomic<std::size_t> metadata_calls{0}, metadata_bytes{0}, page_calls{0};
    mutable std::mutex gate;
    mutable std::condition_variable blocked;
    bool hold = false;
    bool truncated = false;
    void release() {
        std::scoped_lock lock(gate);
        hold = false;
        blocked.notify_all();
    }

protected:
    cpr::Response make_get_request(const std::string& url, const cpr::Header& headers,
                                   int timeout, std::size_t limit) const override {
        cpr::Response r;
        r.status_code = 200;
        r.error.code = cpr::ErrorCode::OK;
        if (url.find("/drive/v3/files/synthetic_") != std::string::npos) {
            ++media_calls;
            r.text = "object bytes";
            return r;
        }
        if (url.find("/drive/v3/files?q=") == std::string::npos)
            return MockKasumiVaultService::make_get_request(url, headers, timeout, limit);
        ++metadata_calls;
        {
            std::unique_lock lock(gate);
            blocked.wait_for(lock, std::chrono::seconds(2), [&]{return !hold;});
        }
        std::vector<std::size_t> indexes;
        const std::string pattern = "name%20%3D%20%27";
        std::size_t next = 0;
        if (url.find(pattern) != std::string::npos) {
            for (auto pos = url.find(pattern); pos != std::string::npos; pos = url.find(pattern,pos + pattern.size())) {
                const auto index = std::stoull(url.substr(pos + pattern.size(),64));
                if (index < total) indexes.push_back(index);
            }
        } else {
            ++page_calls;
            const auto cursor = url.find("&pageToken=");
            const auto start = cursor == std::string::npos ? std::size_t{0}
                : static_cast<std::size_t>(std::stoull(url.substr(cursor + 11)));
            const auto end = std::min(total, start + 1000);
            for (auto i = start; i < end; ++i) indexes.push_back(i);
            if (truncated || end < total) next = end;
        }
        r.text = R"({"files":[)";
        for (const auto index : indexes) {
            if (r.text.back() != '[') r.text += ',';
            r.text += R"({"id":"synthetic_)" + std::to_string(index) + R"(","name":")" + path_name(index) +
                      R"(","mimeType":"application/octet-stream","size":"1048576"})";
        }
        r.text += "]";
        if (next) r.text += R"(,"nextPageToken":")" + std::to_string(next) + "\"";
        r.text += "}";
        metadata_bytes += r.text.size();
        return r;
    }
};

} // namespace

TEST_CASE("KasumiVaultService - Path and Folder ID validation", "[kasumi]") {
    SECTION("extract_folder_id parses raw IDs and Drive URLs cleanly") {
        REQUIRE(KasumiVaultService::extract_folder_id("1AbCDefGhIjkLmNoPqRsTuVwXyZ123456") ==
                std::optional<std::string>("1AbCDefGhIjkLmNoPqRsTuVwXyZ123456"));
        REQUIRE(KasumiVaultService::extract_folder_id(
                    "https://drive.google.com/drive/folders/1AbCDefGhIjkLmNoPqRsTuVwXyZ123456?usp=sharing") ==
                std::optional<std::string>("1AbCDefGhIjkLmNoPqRsTuVwXyZ123456"));
        REQUIRE(KasumiVaultService::extract_folder_id(
                    "https://drive.google.com/drive/u/0/folders/1AbCDefGhIjkLmNoPqRsTuVwXyZ123456") ==
                std::optional<std::string>("1AbCDefGhIjkLmNoPqRsTuVwXyZ123456"));

        REQUIRE_FALSE(KasumiVaultService::extract_folder_id("short").has_value());
        REQUIRE_FALSE(KasumiVaultService::extract_folder_id("https://evil.example/folders/1AbCDefGhIjkLmNoPqRsTuVwXyZ123456").has_value());
        REQUIRE_FALSE(KasumiVaultService::extract_folder_id("../etc/passwd").has_value());
    }

    SECTION("parse_relative_path blocks traversal and accepts valid relative paths") {
        const auto empty = KasumiVaultService::parse_relative_path("", true);
        REQUIRE(empty.has_value());
        REQUIRE(empty->empty());
        REQUIRE_FALSE(KasumiVaultService::parse_relative_path("", false).has_value());

        const auto prefix = KasumiVaultService::parse_relative_path("a1b2c3d4/heads/", true);
        REQUIRE(prefix.has_value());
        REQUIRE(*prefix == std::vector<std::string>({"a1b2c3d4", "heads"}));

        REQUIRE_FALSE(KasumiVaultService::parse_relative_path("/abs/path", true).has_value());
        REQUIRE_FALSE(KasumiVaultService::parse_relative_path("../escape", true).has_value());
        REQUIRE_FALSE(KasumiVaultService::parse_relative_path("a/../b", false).has_value());
        REQUIRE_FALSE(KasumiVaultService::parse_relative_path("a\\b", false).has_value());
        REQUIRE_FALSE(KasumiVaultService::parse_relative_path("a/./b", false).has_value());
    }
}

TEST_CASE("KasumiVaultService & ApiRouter - Self-hosted CRUD, listing, download, and public 404 gate", "[kasumi][deployment]") {
    const std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("kasumi_pepper_test", "kasumi_jwt_secret_for_tests", &mock_email);
    auth.set_database_pool(pool);
    FolderManager folder_mgr(pool);
    FileManager file_mgr(pool);
    FileChunker chunker("./vault_kasumi_test/");
    std::filesystem::create_directories("./vault_kasumi_test/");

    uint64_t user_a = 0;
    uint64_t user_b = 0;
    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('kasumi_user_a', 'kasumi_user_b')");
        user_a = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('kasumi_user_a', 'kasumi_a@test.com', 'hash', true) RETURNING id")[0][0].as<uint64_t>();
        user_b = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('kasumi_user_b', 'kasumi_b@test.com', 'hash', true) RETURNING id")[0][0].as<uint64_t>();
        txn.commit();
    }

    TempSaJsonFile sa_file;
    MockKasumiVaultService service(pool, sa_file.path.string());
    REQUIRE(service.is_configured());
    REQUIRE(service.service_account_email() == "kasumi-test@nanika-unit-test.iam.gserviceaccount.com");

    const std::string token_a = auth.generate_token(user_a);
    const std::string token_b = auth.generate_token(user_b);

    SECTION("Bounded warmup across synthetic catalog sizes") {
        if (!std::getenv("NANIKA_RUN_KASUMI_SCALE")) return;
        const auto vault = service.link_vault(user_a, "Scale", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        for (const auto n : {3000u,65537u,100000u}) {
            CatalogDrive scale(pool, sa_file.path.string());
            scale.total = n;
            const auto start = std::chrono::steady_clock::now();
            std::vector<std::string> visible{path_name(0), path_name(n-1)};
            for (int i = 1; i < 47; i++) visible.push_back(path_name(i));
            REQUIRE(scale.queue_paths(user_a, vault.id, std::string(32, 'a'), 1, visible));
            scale.process_next_warmup({});
            REQUIRE(scale.page_calls.load() == 0);
            REQUIRE(scale.metadata_calls.load() == 4);
            const auto lookup = std::chrono::steady_clock::now();
            const auto calls = scale.metadata_calls.load();
            REQUIRE(scale.download_object(user_a,vault.id,path_name(0)).body == "object bytes");
            REQUIRE(scale.download_object(user_a,vault.id,path_name(n-1)).body == "object bytes");
            const auto end = std::chrono::steady_clock::now();
            std::cout << "catalog=" << n << " calls=" << scale.metadata_calls
                      << " metadata_bytes=" << scale.metadata_bytes << " warm_ms="
                      << std::chrono::duration<double,std::milli>(lookup-start).count()
                      << " read_ms=" << std::chrono::duration<double,std::milli>(end-lookup).count()
                      << " misses=" << scale.metadata_calls.load()-calls << "\n";
            REQUIRE(scale.metadata_calls.load() == calls);
        }
    }

    SECTION("warming skips cached and duplicated names and cancels obsolete work") {
        CatalogDrive drive(pool,sa_file.path.string());
        const auto vault = drive.link_vault(user_a, "Cache", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        const std::string scope(32,'b');
        REQUIRE_THROWS(drive.queue_paths(user_b, vault.id, scope, 1, {path_name(1)}));
        REQUIRE_THROWS(drive.queue_paths(user_a, vault.id, scope, 1, {"not-an-object"}));
        REQUIRE_THROWS(drive.queue_paths(user_a, vault.id, scope, 1, std::vector<std::string>(49,path_name(9))));
        REQUIRE(drive.queue_paths(user_a, vault.id, scope, 1, {path_name(1)}));
        REQUIRE(drive.queue_paths(user_a, vault.id, scope, 2, {}));
        REQUIRE_FALSE(drive.queue_paths(user_a, vault.id, scope, 1, {path_name(1)}));
        REQUIRE(drive.queue_paths(user_a, vault.id, scope, 3, {path_name(2),path_name(2)}));
        drive.process_next_warmup({});
        REQUIRE(drive.metadata_calls.load() == 1);
        REQUIRE(drive.queue_paths(user_a, vault.id, scope, 4, {path_name(2)}));
        drive.process_next_warmup({});
        REQUIRE(drive.download_object(user_a,vault.id,path_name(2)).body == "object bytes");
        REQUIRE(drive.metadata_calls.load() == 1);
        REQUIRE(drive.download_object(user_a,vault.id,path_name(1)).body == "object bytes");
        REQUIRE(drive.metadata_calls.load() == 2);
        REQUIRE(drive.page_calls.load() == 0);
        REQUIRE_THROWS(drive.download_object(user_b,vault.id,path_name(1)));
        REQUIRE(drive.delete_vault(user_a,vault.id));
        REQUIRE_THROWS(drive.download_object(user_a,vault.id,path_name(2)));
    }

    SECTION("a foreground request joins a warm lookup and navigation cancels subsequent batches") {
        CatalogDrive drive(pool, sa_file.path.string());
        const auto vault = drive.link_vault(user_a, "Cache", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        const std::string scope(32,'c');
        drive.hold = true;
        REQUIRE(drive.queue_paths(user_a, vault.id, scope, 1, {path_name(2)}));
        auto warm = std::async(std::launch::async, [&]{drive.process_next_warmup({});});
        for (int i=0; i<400 && !drive.metadata_calls; ++i)
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        REQUIRE(drive.metadata_calls == 1);
        auto direct = std::async(std::launch::async, [&]{return drive.download_object(user_a,vault.id,path_name(2));});
        REQUIRE(direct.wait_for(std::chrono::milliseconds(20)) == std::future_status::timeout);
        drive.release();
        warm.get();
        REQUIRE(direct.get().body == "object bytes");
        REQUIRE(drive.metadata_calls.load() == 1);

        drive.hold = true;
        std::vector<std::string> batch;
        for (int i = 100; i < 148; ++i) batch.push_back(path_name(i));
        REQUIRE(drive.queue_paths(user_a,vault.id,scope,2,batch));
        auto cancelled = std::async(std::launch::async, [&]{drive.process_next_warmup({});});
        for (int i=0; i<400 && drive.metadata_calls==1; ++i)
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        REQUIRE(drive.metadata_calls == 2);
        REQUIRE(drive.queue_paths(user_a,vault.id,scope,3,{}));
        drive.release();
        cancelled.get();
        REQUIRE(drive.metadata_calls == 2);
        REQUIRE(drive.download_object(user_a,vault.id,path_name(100)).body == "object bytes");
        REQUIRE(drive.metadata_calls == 3);
    }

    SECTION("a partial listing never becomes proof of completeness") {
        CatalogDrive drive(pool, sa_file.path.string());
        drive.total = 2;
        drive.truncated = true;
        const auto vault = drive.link_vault(user_a, "Partial", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        REQUIRE_THROWS_WITH(drive.list_prefix(user_a, vault.id, ""), "INCOMPLETE_LISTING");
        drive.truncated = false;
        REQUIRE(drive.list_prefix(user_a, vault.id, "").size() == 2);
        REQUIRE_THROWS_WITH(drive.download_object(user_a,vault.id,path_name(3)), "OBJECT_NOT_FOUND");
    }

    SECTION("Warmup hints are authenticated, bounded and monotonic") {
        const auto vault = service.link_vault(user_a, "Hints", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        NanikaCrowApp app;
        ApiRouter router(pool, auth, folder_mgr, &file_mgr, &chunker, nullptr,
                         {}, false, {}, nullptr, ServerCapabilities::for_self_hosted(), &service);
        router.setup_routes(app);
        app.validate();
        const auto post = [&](const std::string& token, std::string seq, std::string name) {
            crow::request req;
            req.url = "/api/self-hosted/kasumi/vaults/" + std::to_string(vault.id) + "/warm";
            req.method = crow::HTTPMethod::Post;
            if (!token.empty()) req.add_header("Authorization", "Bearer " + token);
            req.add_header("Content-Type", "application/json");
            req.body = R"({"scope":"00000000000000000000000000000000","sequence":)" + seq +
                       R"(,"objects":[")" + name + R"("]})";
            crow::response res;
            app.handle_full(req,res);
            return res.code;
        };
        REQUIRE(post("", "1", path_name(9)) == 401);
        REQUIRE(post(token_b, "1", path_name(9)) == 404);
        REQUIRE(post(token_a, "-1", path_name(9)) == 400);
        REQUIRE(post(token_a, "1.7", path_name(9)) == 400);
        REQUIRE(post(token_a, "1", "../invalid") == 400);
        REQUIRE(post(token_a, "1", std::string(4097, 'f')) == 400);
        REQUIRE(post(token_a, "2", path_name(9)) == 202);
        REQUIRE(post(token_a, "1", path_name(9)) == 204);
    }

    SECTION("Full CRUD, prefix listing, object download, and user isolation") {
        const auto linked = service.link_vault(
            user_a, "", "https://drive.google.com/drive/folders/1AbCDefGhIjkLmNoPqRsTuVwXyZ123456?usp=drive_link");
        REQUIRE(linked.name == "KasumiBackup");
        REQUIRE(linked.root_folder_id == "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        REQUIRE(service.token_calls.load() == 1);

        // Duplicate link rejected
        REQUIRE_THROWS_AS(
            service.link_vault(user_a, "Dup", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456"),
            std::runtime_error);

        // Forbidden folder rejected
        REQUIRE_THROWS_AS(
            service.link_vault(user_a, "NoAccess", "1AbCForbiddenFolder00000000000"),
            std::runtime_error);

        // List prefix warms path cache; subsequent download uses cached token & cached file id
        const auto entries = service.list_prefix(user_a, linked.id, "historyns/headsns");
        REQUIRE(entries.size() == 1);
        REQUIRE(entries[0].name == "abcd-ef01");
        REQUIRE(entries[0].path == "historyns/headsns/abcd-ef01");
        REQUIRE(entries[0].size_bytes == 128);
        REQUIRE_FALSE(entries[0].is_folder);

        const int gets_before_dl = service.get_calls.load();
        const auto downloaded = service.download_object(user_a, linked.id, "historyns/headsns/abcd-ef01");
        REQUIRE(downloaded.body == "ENCRYPTED_KASUMI_BYTES");
        // Only 1 HTTP GET (alt=media), zero extra resolution queries thanks to path cache, and token stayed cached
        REQUIRE(service.get_calls.load() == gets_before_dl + 1);
        REQUIRE(service.token_calls.load() == 1);

        // User B cannot list, download, or delete User A's vault
        REQUIRE_THROWS_AS(service.list_prefix(user_b, linked.id, ""), std::runtime_error);
        REQUIRE_THROWS_AS(service.download_object(user_b, linked.id, "historyns/headsns/abcd-ef01"), std::runtime_error);
        REQUIRE_FALSE(service.delete_vault(user_b, linked.id));
        REQUIRE(service.delete_vault(user_a, linked.id));
    }

    SECTION("Ciphertext cache reuses content only within a linked vault") {
        const auto a = service.link_vault(user_a, "A", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        const auto b = service.link_vault(user_b, "B", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        REQUIRE(service.download_object(user_a, a.id, cacheable_object_name).body == "CIPHERTEXT");
        REQUIRE(service.download_object(user_a, a.id, cacheable_object_name).body == "CIPHERTEXT");
        REQUIRE(service.media_calls.load() == 1);
        REQUIRE_THROWS_AS(service.download_object(user_b, a.id, cacheable_object_name), std::runtime_error);
        REQUIRE(service.download_object(user_b, b.id, cacheable_object_name).body == "CIPHERTEXT");
        REQUIRE(service.media_calls.load() == 2);
        REQUIRE(service.delete_vault(user_a, a.id));
        REQUIRE_THROWS_AS(service.download_object(user_a, a.id, cacheable_object_name), std::runtime_error);
    }

    SECTION("Interrupted HTTP 200 is retried without caching the partial body") {
        const auto vault = service.link_vault(user_a, "Cache", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        service.partial_body = true;
        REQUIRE_THROWS(service.download_object(user_a, vault.id, cacheable_object_name));
        service.partial_body = false;
        REQUIRE(service.download_object(user_a, vault.id, cacheable_object_name).body == "CIPHERTEXT");
        REQUIRE(service.media_calls.load() == 2);
    }

    SECTION("Preview uses a bounded range and keeps the full object cache separate") {
        const auto vault = service.link_vault(user_a, "Preview", "1AbCDefGhIjkLmNoPqRsTuVwXyZ123456");
        REQUIRE_THROWS_AS(service.download_object(user_b, vault.id, cacheable_object_name, true),
                          std::runtime_error);
        service.oversized_prefix = true;
        REQUIRE_THROWS_AS(service.download_object(user_a, vault.id, cacheable_object_name, true),
                          std::runtime_error);
        service.oversized_prefix = false;
        REQUIRE(service.download_object(user_a, vault.id, cacheable_object_name, true).body.size() == 1048654);
        REQUIRE(service.download_object(user_a, vault.id, cacheable_object_name).body == "CIPHERTEXT");
        REQUIRE(service.download_object(user_a, vault.id, cacheable_object_name, true).body == "CIPHERTEXT");
        REQUIRE(service.media_calls.load() == 3);
    }

    SECTION("Public Crow router does NOT register Kasumi routes (returns 404); SelfHosted does (returns 200)") {
        {
            NanikaCrowApp public_app;
            ApiRouter public_router(pool, auth, folder_mgr, &file_mgr, &chunker, nullptr,
                                    {}, false, {}, nullptr, ServerCapabilities::for_public(), nullptr);
            public_router.setup_routes(public_app);
            public_app.validate();

            crow::request req;
            req.url = "/api/self-hosted/kasumi/config";
            req.method = crow::HTTPMethod::Get;
            req.add_header("Authorization", "Bearer " + token_a);
            crow::response res;
            public_app.handle_full(req, res);
            REQUIRE(res.code == 404);
        }

        {
            NanikaCrowApp self_app;
            auto caps = ServerCapabilities::for_self_hosted();
            ApiRouter self_router(pool, auth, folder_mgr, &file_mgr, &chunker, nullptr,
                                  {}, false, {}, nullptr, caps, &service);
            self_router.setup_routes(self_app);
            self_app.validate();

            crow::request req;
            req.url = "/api/self-hosted/kasumi/config";
            req.method = crow::HTTPMethod::Get;
            req.add_header("Authorization", "Bearer " + token_a);
            crow::response res;
            self_app.handle_full(req, res);
            REQUIRE(res.code == 200);
            const auto body = crow::json::load(res.body);
            REQUIRE(body["enabled"].b() == true);
            REQUIRE(body["configured"].b() == true);
            REQUIRE(std::string(body["service_account_email"].s()) ==
                    "kasumi-test@nanika-unit-test.iam.gserviceaccount.com");
        }
    }
}

TEST_CASE("Kasumi path LRU evicts incrementally on count, byte pressure and expiry", "[kasumi]") {
    KasumiPathCache cache;
    const auto now = std::chrono::steady_clock::now();
    const auto later = now + std::chrono::minutes(2);
    for (int i=0; i<65536; ++i) cache.put(path_name(i), {"id",false,later});
    REQUIRE(cache.get(path_name(0)));
    cache.put(path_name(65536), {"next", false,later});
    REQUIRE_FALSE(cache.get(path_name(1)));
    REQUIRE(cache.get(path_name(0)));
    REQUIRE(cache.get(path_name(65536)));
    cache.put("stale", {"expired",false,now});
    REQUIRE_FALSE(cache.get("stale"));
    KasumiPathCache small(50, 8);
    small.put("one",{"id",false,later});
    small.put("two",{"id",false,later});
    REQUIRE_FALSE(small.get("one"));
    REQUIRE(small.get("two"));
}
