#include <catch2/catch_test_macros.hpp>
#include "app/DeploymentConfig.hpp"
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/drive/FileManager.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/auth/AuthService.hpp"
#include "infrastructure/google_drive/GoogleDriveService.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "test_helpers.hpp"
#include <crow_all.h>
#include <cstdlib>
#include <filesystem>
#include <stdexcept>
#include <string>

namespace {
struct EnvGuard {
    std::string key;
    std::optional<std::string> previous;

    explicit EnvGuard(std::string k, const char* temp_val) : key(std::move(k)) {
        if (const char* cur = std::getenv(key.c_str())) {
            previous = std::string(cur);
        }
        if (temp_val) {
            set_test_environment(key.c_str(), temp_val);
        } else {
#ifdef _WIN32
            _putenv_s(key.c_str(), "");
#else
            unsetenv(key.c_str());
#endif
        }
    }

    ~EnvGuard() {
        if (previous.has_value()) {
            set_test_environment(key.c_str(), previous->c_str());
        } else {
#ifdef _WIN32
            _putenv_s(key.c_str(), "");
#else
            unsetenv(key.c_str());
#endif
        }
    }
};
} // namespace

TEST_CASE("DeploymentConfig - Fail-closed parsing and capabilities", "[deployment]") {
    EnvGuard configured_origin("NANIKA_UPLOAD_ORIGIN", "https://uploads.example.test");
    SECTION("parse_mode defaults to Public and rejects unknown values") {
        REQUIRE(DeploymentConfig::parse_mode("") == DeploymentMode::Public);
        REQUIRE(DeploymentConfig::parse_mode("   ") == DeploymentMode::Public);
        REQUIRE(DeploymentConfig::parse_mode("public") == DeploymentMode::Public);
        REQUIRE(DeploymentConfig::parse_mode("PUBLIC") == DeploymentMode::Public);
        REQUIRE(DeploymentConfig::parse_mode("self-hosted") == DeploymentMode::SelfHosted);
        REQUIRE(DeploymentConfig::parse_mode("  Self-Hosted ") == DeploymentMode::SelfHosted);

        REQUIRE_THROWS_AS(DeploymentConfig::parse_mode("staging"), std::invalid_argument);
        REQUIRE_THROWS_AS(DeploymentConfig::parse_mode("private"), std::invalid_argument);
    }

    SECTION("parse_local_quota_bytes handles unlimited and finite values") {
        REQUIRE(DeploymentConfig::parse_local_quota_bytes("") == 0ULL);
        REQUIRE(DeploymentConfig::parse_local_quota_bytes("0") == 0ULL);
        REQUIRE(DeploymentConfig::parse_local_quota_bytes("unlimited") == 0ULL);
        REQUIRE(DeploymentConfig::parse_local_quota_bytes(" UNLIMITED ") == 0ULL);
        REQUIRE(DeploymentConfig::parse_local_quota_bytes("10737418240") == 10737418240ULL);

        REQUIRE_THROWS_AS(DeploymentConfig::parse_local_quota_bytes("-1"), std::invalid_argument);
        REQUIRE_THROWS_AS(DeploymentConfig::parse_local_quota_bytes("10gb"), std::invalid_argument);
    }

    SECTION("upload origin is required in both modes") {
        EnvGuard origin("NANIKA_UPLOAD_ORIGIN", "");
        for (const char* value : {"public", "self-hosted"}) {
            EnvGuard mode("NANIKA_DEPLOYMENT_MODE", value);
            CAPTURE(value);
            CHECK_THROWS_AS(DeploymentConfig::from_environment(), std::invalid_argument);
        }
    }

    SECTION("upload must use a separate hostname") {
        EnvGuard instance("NANIKA_INSTANCE_URL", "https://UPLOADS.example.test.:443/");
        REQUIRE_THROWS_AS(DeploymentConfig::from_environment(), std::invalid_argument);
    }

    SECTION("upload origin requires HTTPS and excludes paths and credentials") {
        {
            EnvGuard origin("NANIKA_UPLOAD_ORIGIN", "https://uploads.example.test:8443/");
            CHECK(DeploymentConfig::upload_origin_from_environment() == "https://uploads.example.test:8443");
        }
        for (const char* url : {"http://uploads.example.test", "https://uploads.example.test/api",
                                "https://a@uploads.example.test", "https://uploads.example.test:65536",
                                "https://uploads.example.test; connect-src *"}) {
            EnvGuard origin("NANIKA_UPLOAD_ORIGIN", url);
            CAPTURE(url);
            CHECK_THROWS_AS(DeploymentConfig::from_environment(), std::invalid_argument);
        }
    }

    SECTION("from_environment applies fail-closed public defaults and configurable self-hosted policy") {
        {
            EnvGuard mode("NANIKA_DEPLOYMENT_MODE", "");
            EnvGuard local("NANIKA_LOCAL_UPLOADS", "true");
            const auto cfg = DeploymentConfig::from_environment();
            REQUIRE(cfg.mode == DeploymentMode::Public);
            REQUIRE_FALSE(cfg.capabilities.is_self_hosted());
            // In public mode, local uploads stay strictly disabled even if NANIKA_LOCAL_UPLOADS=true
            REQUIRE_FALSE(cfg.capabilities.local_storage.uploads_enabled);
            REQUIRE_FALSE(cfg.capabilities.kasumi_vault_routes_enabled);
        }

        {
            EnvGuard mode("NANIKA_DEPLOYMENT_MODE", "self-hosted");
            EnvGuard local("NANIKA_LOCAL_UPLOADS", "");
            EnvGuard quota("NANIKA_LOCAL_QUOTA_BYTES", "");
            const auto cfg = DeploymentConfig::from_environment();
            REQUIRE(cfg.mode == DeploymentMode::SelfHosted);
            REQUIRE(cfg.capabilities.is_self_hosted());
            REQUIRE(cfg.capabilities.local_storage.uploads_enabled);
            REQUIRE(cfg.capabilities.local_storage.quota_override_bytes == 0ULL);
            REQUIRE(cfg.capabilities.kasumi_vault_routes_enabled);
        }

        {
            EnvGuard mode("NANIKA_DEPLOYMENT_MODE", "self-hosted");
            EnvGuard local("NANIKA_LOCAL_UPLOADS", "false");
            EnvGuard quota("NANIKA_LOCAL_QUOTA_BYTES", "5368709120");
            const auto cfg = DeploymentConfig::from_environment();
            REQUIRE(cfg.capabilities.is_self_hosted());
            REQUIRE_FALSE(cfg.capabilities.local_storage.uploads_enabled);
            REQUIRE(cfg.capabilities.local_storage.quota_override_bytes == 5368709120ULL);
        }
    }

    SECTION("PUBSHARE_ENABLED controls pubshare capability across both public and self-hosted modes") {
        for (const char* mode_val : {"public", "self-hosted"}) {
            EnvGuard mode("NANIKA_DEPLOYMENT_MODE", mode_val);
            CAPTURE(mode_val);
            {
                EnvGuard pub("PUBSHARE_ENABLED", "true");
                CHECK(DeploymentConfig::from_environment().capabilities.pubshare_enabled);
            }
            {
                EnvGuard pub("PUBSHARE_ENABLED", "1");
                CHECK(DeploymentConfig::from_environment().capabilities.pubshare_enabled);
            }
            {
                EnvGuard pub("PUBSHARE_ENABLED", "false");
                CHECK_FALSE(DeploymentConfig::from_environment().capabilities.pubshare_enabled);
            }
            {
                EnvGuard pub("PUBSHARE_ENABLED", "0");
                CHECK_FALSE(DeploymentConfig::from_environment().capabilities.pubshare_enabled);
            }
            {
                EnvGuard pub("PUBSHARE_ENABLED", "invalid");
                CHECK_THROWS_AS(DeploymentConfig::from_environment(), std::invalid_argument);
            }
        }
    }
}

TEST_CASE("FileManager & ApiRouter - Local quota override and unlimited policy", "[deployment][quotas]") {
    const std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("deploy_pepper_test", "deploy_jwt_secret_key_for_tests", &mock_email);
    FolderManager folder_mgr(pool);

    int user_id = 0;
    int folder_id = 0;
    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username = 'deploy_quota_user'");
        auto res_u = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified, used_storage_bytes, max_storage_bytes) "
            "VALUES ('deploy_quota_user', 'deploy_quota@test.com', 'hash', true, 1048576, 5368709120) RETURNING id");
        user_id = res_u[0][0].as<int>();
        auto res_f = txn.exec(
            "INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, 'root_enc', 'deploy_rhash') RETURNING id",
            pqxx::params{user_id});
        folder_id = res_f[0][0].as<int>();
        txn.commit();
    }

    SECTION("quota_override_bytes == 0 (unlimited) allows uploads exceeding DB max_storage_bytes without hitting used+size > 0") {
        LocalStoragePolicy unlimited_policy;
        unlimited_policy.uploads_enabled = true;
        unlimited_policy.quota_override_bytes = 0ULL;

        FileManager file_mgr(pool, unlimited_policy);

        // User already has used_storage_bytes = 1 MiB and DB max_storage_bytes = 5 GiB.
        // Uploading 10 GiB (above DB limit AND with used + size > 0) must succeed!
        const uint64_t ten_gib = 10ULL * 1024ULL * 1024ULL * 1024ULL;
        const int file_id = file_mgr.init_upload(
            static_cast<uint64_t>(user_id),
            static_cast<uint64_t>(folder_id),
            "huge_enc",
            "huge_name_hash_1",
            "huge_fdk",
            ten_gib,
            2560);
        REQUIRE(file_id > 0);

        BatchInitItem batch_item;
        batch_item.folder_id = static_cast<uint64_t>(folder_id);
        batch_item.enc_name = "huge_batch_enc";
        batch_item.name_hash = "huge_batch_hash_1";
        batch_item.encrypted_fdk = "huge_fdk";
        batch_item.size_bytes = ten_gib;
        batch_item.total_chunks = 2560;
        batch_item.storage_provider = "local";

        const auto batch_res = file_mgr.batch_init_uploads(static_cast<uint64_t>(user_id), {batch_item});
        REQUIRE(batch_res.size() == 1);
        REQUIRE(batch_res[0].file_id > 0);

        const auto quota_json = crow::json::load(file_mgr.get_user_quota(static_cast<uint64_t>(user_id)).dump());
        REQUIRE(quota_json["max_bytes"].i() == 0);
    }

    SECTION("explicit positive quota_override_bytes enforces override cap even below DB limit") {
        LocalStoragePolicy capped_policy;
        capped_policy.uploads_enabled = true;
        capped_policy.quota_override_bytes = 2048ULL;

        FileManager file_mgr(pool, capped_policy);

        // DB user already has used_storage_bytes = 1 MiB (> 2048 bytes), so any upload must fail
        REQUIRE_THROWS_AS(
            file_mgr.init_upload(
                static_cast<uint64_t>(user_id),
                static_cast<uint64_t>(folder_id),
                "over_cap_enc",
                "over_cap_hash_1",
                "fdk",
                512ULL,
                1),
            std::runtime_error);

        const auto quota_json = crow::json::load(file_mgr.get_user_quota(static_cast<uint64_t>(user_id)).dump());
        REQUIRE(quota_json["max_bytes"].u() == 2048ULL);
    }

    SECTION("ApiRouter public capabilities block local targets") {
        FileManager file_mgr(pool, ServerCapabilities::for_public().local_storage);
        GoogleDriveService gdrive_public(pool);
        FileChunker chunker("./vault_deploy_public_test/");
        std::filesystem::create_directories("./vault_deploy_public_test/");

        ApiRouter router(pool, auth, folder_mgr, &file_mgr, &chunker, &gdrive_public,
                         {}, false, {}, nullptr, ServerCapabilities::for_public());

        const std::string token = auth.generate_token(static_cast<uint64_t>(user_id));
        crow::request targets_req;
        targets_req.url = "/api/storage/targets";
        targets_req.add_header("Authorization", "Bearer " + token);
        const auto targets_res = router.google_routes_for_testing().handle_get_storage_targets(targets_req);
        REQUIRE(targets_res.code == 200);
        const auto targets_body = crow::json::load(targets_res.body);
        REQUIRE(targets_body["local_uploads_enabled"].b() == false);
        REQUIRE(targets_body["targets"].size() == 0);
    }
}
