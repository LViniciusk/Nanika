#include <catch2/catch_test_macros.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FileManager.hpp"
#include "modules/drive/FolderManager.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "test_helpers.hpp"
#include "utils/RandomIds.hpp"
#include <crow_all.h>
#include <filesystem>
#include <fstream>
#include <sodium.h>
#include <string>
#include <vector>

namespace {

std::string encoded_share_password(const std::string& password) {
    std::string encoded(sodium_base64_ENCODED_LEN(password.size(), sodium_base64_VARIANT_URLSAFE_NO_PADDING), '\0');
    sodium_bin2base64(encoded.data(), encoded.size(), reinterpret_cast<const unsigned char*>(password.data()),
                      password.size(), sodium_base64_VARIANT_URLSAFE_NO_PADDING);
    encoded.resize(std::char_traits<char>::length(encoded.c_str()));
    return encoded;
}

struct ShareOptionsFixture {
    std::string test_dir = "./test_share_options/";
    DatabasePool pool{2, get_secure_conn_string()};
    MockEmailService mock_email;
    AuthService auth{"share_options_pepper", "share_options_secret", &mock_email};
    FileManager file_mgr{pool};
    nanika::sharing::Repository shares{pool};
    FolderManager folder_mgr{pool};
    FileChunker chunker{test_dir};
    ApiRouter router{pool, auth, folder_mgr, &file_mgr, &chunker};

    int user_a_id = 0;
    int user_b_id = 0;
    int file_id = 0;
    std::string token_a;
    std::string token_b;

    ShareOptionsFixture() {
        std::filesystem::create_directories(test_dir);

        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('share_opt_user_a', 'share_opt_user_b')");
        user_a_id = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('share_opt_user_a', 'share_opt_user_a@test.com', 'hash_a', true) RETURNING id"
        )[0][0].as<int>();
        user_b_id = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('share_opt_user_b', 'share_opt_user_b@test.com', 'hash_b', true) RETURNING id"
        )[0][0].as<int>();
        file_id = txn.exec(
            "INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, "
            "total_chunks, is_upload_complete) "
            "VALUES ($1, 'share_options_file', 'share_options_hash', 'mock_fdk', 21, 1, true) "
            "RETURNING id",
            pqxx::params{user_a_id}
        )[0][0].as<int>();
        txn.commit();

        std::ofstream out(test_dir + std::to_string(file_id) + ".dat", std::ios::binary);
        out << "Conteudo Opcoes Share";
        out.close();

        token_a = auth.generate_token(static_cast<uint64_t>(user_a_id));
        token_b = auth.generate_token(static_cast<uint64_t>(user_b_id));
    }

    ~ShareOptionsFixture() {
        try {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM users WHERE username IN ('share_opt_user_a', 'share_opt_user_b')");
            txn.commit();
        } catch (...) {
        }
        std::filesystem::remove_all(test_dir);
    }

    std::string create_share(const std::string& options_json,
                             const std::string& token = "") {
        crow::request req;
        req.url = "/files/" + std::to_string(file_id) + "/share";
        req.method = crow::HTTPMethod::Post;
        const auto options = crow::json::load(options_json);
        crow::json::wvalue request_body(options);
        if (!options.has("update_share_id")) request_body["create_only"] = true;
        req.body = request_body.dump();
        req.add_header("Authorization", "Bearer " + (token.empty() ? token_a : token));
        const auto res = router.sharing_routes_for_testing().handle_share_file(req, file_id);
        REQUIRE(res.code == 200);
        const auto body = crow::json::load(res.body);
        REQUIRE(body);
        REQUIRE(body.has("share_uuid"));
        return body["share_uuid"].s();
    }

    crow::response metadata(const std::string& uuid, const std::string& password = "") {
        crow::request req;
        req.url = "/share/" + uuid;
        req.method = crow::HTTPMethod::Get;
        if (!password.empty()) req.add_header("X-Share-Password-UTF8", encoded_share_password(password));
        return router.sharing_routes_for_testing().handle_get_share_metadata(req, uuid);
    }

    crow::response download(const std::string& uuid,
                            const std::string& password = "",
                            bool count = false,
                            const std::string& range = "") {
        crow::request req;
        req.url = "/share/" + uuid + "/download";
        req.method = crow::HTTPMethod::Get;
        if (!password.empty()) req.add_header("X-Share-Password-UTF8", encoded_share_password(password));
        if (count) req.add_header("X-Share-Download", "1");
        if (!range.empty()) req.add_header("Range", range);
        return router.sharing_routes_for_testing().handle_get_shared_file(req, uuid);
    }

    crow::response count_download(const std::string& uuid, const std::string& password = "") {
        crow::request req;
        req.url = "/share/" + uuid + "/download-count";
        req.method = crow::HTTPMethod::Post;
        if (!password.empty()) req.add_header("X-Share-Password-UTF8", encoded_share_password(password));
        return router.sharing_routes_for_testing().handle_count_shared_download(req, uuid);
    }

    crow::response accesses(const std::string& token, int target_file_id = -1) {
        crow::request req;
        req.url = "/files/" + std::to_string(target_file_id > 0 ? target_file_id : file_id) + "/share/accesses";
        req.method = crow::HTTPMethod::Get;
        if (!token.empty()) req.add_header("Authorization", "Bearer " + token);
        return router.sharing_routes_for_testing().handle_get_share_accesses(req, target_file_id > 0 ? target_file_id : file_id);
    }

    crow::response list_shares(const std::string& token = "", int target_file_id = -1) {
        crow::request req;
        req.url = "/files/" + std::to_string(target_file_id > 0 ? target_file_id : file_id) + "/shares";
        req.method = crow::HTTPMethod::Get;
        if (!token.empty()) req.add_header("Authorization", "Bearer " + token);
        return router.sharing_routes_for_testing().handle_list_shares(req, target_file_id > 0 ? target_file_id : file_id);
    }

    int scalar_int(const std::string& query, const std::string& value) {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        const auto rows = txn.exec(query, pqxx::params{value});
        txn.commit();
        return rows[0][0].as<int>();
    }

    int share_id_for(const std::string& uuid) {
        return scalar_int("SELECT id FROM shared_links WHERE share_uuid = $1", uuid);
    }
};

}  // namespace

TEST_CASE("API Share - Opcoes avancadas, senha, limite e log de acesso",
          "[api][share][options][security]") {
    ShareOptionsFixture fx;

    SECTION("renomear atualiza o nome cifrado do mesmo link e preserva suas opções") {
        const auto uuid = fx.create_share(
            R"({"encrypted_name_fdk":"old_public_name","password":"segredo123","max_downloads":5})");
        REQUIRE(fx.count_download(uuid, "segredo123").code == 200);
        crow::request request;
        request.add_header("Authorization", "Bearer " + fx.token_a);
        request.body = R"({"folder_id":null,"encrypted_name_fdk":"public_name_without_private_rename"})";
        REQUIRE(fx.router.drive_routes_for_testing().handle_update_file(request, fx.file_id).code == 400);
        request.body = R"({"encrypted_name":"new_private_name","name_hash":"new_name_hash","encrypted_name_fdk":"new_public_name"})";
        REQUIRE(fx.router.drive_routes_for_testing().handle_update_file(request, fx.file_id).code == 200);
        request.body = R"({"folder_id":null})";
        REQUIRE(fx.router.drive_routes_for_testing().handle_update_file(request, fx.file_id).code == 200);

        REQUIRE(fx.metadata(uuid).code == 401);
        const auto public_name = fx.metadata(uuid, "segredo123");
        REQUIRE(public_name.code == 200);
        const auto metadata = crow::json::load(public_name.body);
        CHECK(metadata["encrypted_name"].s() == "new_public_name");
        CHECK(metadata["downloads_remaining"].i() == 4);
        CHECK(fx.download(uuid, "segredo123").body == "Conteudo Opcoes Share");

        REQUIRE(fx.router.drive_routes_for_testing().handle_trash_file(request, fx.file_id).code == 200);
        REQUIRE(fx.metadata(uuid, "segredo123").code == 404);
        request.body = std::string(R"({"encrypted_name":"restored_private_name","name_hash":")") +
            std::string(43, 'a') + R"(","encrypted_name_fdk":"restored_public_name"})";
        REQUIRE(fx.router.drive_routes_for_testing().handle_restore_file(request, fx.file_id).code == 200);
        const auto restored = fx.metadata(uuid, "segredo123");
        REQUIRE(restored.code == 200);
        CHECK(crow::json::load(restored.body)["encrypted_name"].s() == "restored_public_name");
    }

    SECTION("UTF-8 base64url funciona para metadados, ranges e contagem") {
        constexpr char8_t raw_password[] = u8"coração😀123";
        const std::string password(reinterpret_cast<const char*>(raw_password), sizeof(raw_password) - 1);
        crow::request creation;
        creation.add_header("Authorization", "Bearer " + fx.token_a);
        creation.body = R"({"encrypted_name_fdk":"shared_name","create_only":true,"password":"cora\u00e7\u00e3o\ud83d\ude00123"})";
        const auto created = fx.router.sharing_routes_for_testing().handle_share_file(creation, fx.file_id);
        REQUIRE(created.code == 200);
        const std::string uuid = crow::json::load(created.body)["share_uuid"].s();
        crow::request req;
        req.add_header("X-Share-Password-UTF8", encoded_share_password(password));
        REQUIRE(fx.router.sharing_routes_for_testing().handle_get_share_metadata(req, uuid).code == 200);
        req.add_header("Range", "bytes=0-4");
        REQUIRE(fx.router.sharing_routes_for_testing().handle_get_shared_file(req, uuid).code == 206);
        REQUIRE(fx.router.sharing_routes_for_testing().handle_count_shared_download(req, uuid).code == 200);
        const auto accesses = crow::json::load(fx.accesses(fx.token_a).body);
        REQUIRE(accesses["share"]["share_id"].s() == uuid);
        REQUIRE(accesses["share"]["download_count"].i() == 1);
        REQUIRE(accesses["share"]["access_count"].i() == 2);

        req.add_header("X-Share-Password", "mixed");
        REQUIRE(fx.router.sharing_routes_for_testing().handle_get_share_metadata(req, uuid).code == 400);

        crow::request raw;
        raw.add_header("X-Share-Password", password);
        REQUIRE(fx.router.sharing_routes_for_testing().handle_get_share_metadata(raw, uuid).code == 400);
        crow::request malformed;
        malformed.add_header("X-Share-Password-UTF8", "##");
        REQUIRE(fx.router.sharing_routes_for_testing().handle_get_share_metadata(malformed, uuid).code == 400);
        REQUIRE(fx.metadata(uuid, "senhaerrada").code == 401);
    }

    SECTION("Criar somente se ausente preserva o link e rejeita limite abaixo do consumo") {
        const auto uuid = fx.create_share(R"({"encrypted_name_fdk":"shared_name","create_only":true,"max_downloads":4})");
        REQUIRE(fx.count_download(uuid).code == 200);
        REQUIRE(fx.count_download(uuid).code == 200);

        crow::request request;
        request.add_header("Authorization", "Bearer " + fx.token_a);
        for (const auto* unsafe : {R"({"encrypted_name_fdk":"other_name"})",
                                   R"({"encrypted_name_fdk":"other_name","create_only":false})"}) {
            request.body = unsafe;
            REQUIRE(fx.router.sharing_routes_for_testing().handle_share_file(request, fx.file_id).code == 400);
        }
        request.body = R"({"encrypted_name_fdk":"other_name","create_only":true})";
        const auto competing = fx.router.sharing_routes_for_testing().handle_share_file(request, fx.file_id);
        CHECK(competing.code == 409);
        CHECK(fx.metadata(uuid).code == 200);

        request.body = "{\"update_share_id\":\"" + uuid + "\",\"max_downloads\":1}";
        const auto lower = fx.router.sharing_routes_for_testing().handle_share_file(request, fx.file_id);
        CHECK(lower.code == 409);
        CHECK(fx.scalar_int("SELECT max_downloads FROM shared_links WHERE share_uuid = $1", uuid) == 4);
    }

    SECTION("Apenas self-hosted pode entregar bytes do Google pelo backend") {
        struct ShareGoogle : MockGoogleDriveService {
            using MockGoogleDriveService::MockGoogleDriveService;
            uint64_t expected_storage = 0;
            unsigned int reads = 0;
            unsigned int revocations = 0;
            std::string read_shared_range(uint64_t storage, const std::string& id,
                                          uint64_t start, size_t length, uint64_t total) override {
                REQUIRE(storage == expected_storage);
                REQUIRE(id == "gShareFixture");
                REQUIRE(start == 0);
                REQUIRE(length == 3);
                REQUIRE(total == 21);
                ++reads;
                return "abc";
            }
            void revoke_public_read_permission(uint64_t, const std::string&, const std::string&) override {
                ++revocations;
            }
        } google(fx.pool);
        ApiRouter router(fx.pool, fx.auth, fx.folder_mgr, &fx.file_mgr, &fx.chunker, &google,
                         {}, false, {}, nullptr, ServerCapabilities::for_self_hosted());
        ApiRouter public_router(fx.pool, fx.auth, fx.folder_mgr, &fx.file_mgr, &fx.chunker, &google,
                                {}, false, {}, nullptr, ServerCapabilities::for_public());
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            google.expected_storage = txn.exec(
                "INSERT INTO user_external_storages (user_id, refresh_token) VALUES ($1, 'fixture') RETURNING id",
                pqxx::params{fx.user_a_id})[0][0].as<uint64_t>();
            txn.exec("UPDATE files SET storage_provider='google_drive', external_storage_id=$1, "
                     "external_file_id='gShareFixture' WHERE id=$2", pqxx::params{google.expected_storage, fx.file_id});
            txn.commit();
        }
        nanika::sharing::Repository::ShareOptions options;
        options.max_downloads = 1;
        options.password = "segredo123";
        const auto uuid = fx.shares.share_file(fx.file_id, fx.user_a_id, "shared_name", options);
        crow::request req;
        req.add_header("Range", "bytes=0-2");
        REQUIRE(router.sharing_routes_for_testing().handle_get_shared_file(req, uuid).code == 401);
        REQUIRE(google.reads == 0);
        req.add_header("X-Share-Password-UTF8", encoded_share_password("segredo123"));
        REQUIRE(router.sharing_routes_for_testing().handle_count_shared_download(req, uuid).code == 200);
        REQUIRE(google.revocations == 1);
        req.add_header("X-Share-Download", "1");
        REQUIRE(router.sharing_routes_for_testing().handle_get_shared_file(req, uuid).code == 410);
        REQUIRE(google.reads == 0);

        options.max_downloads = 2;
        REQUIRE(fx.shares.update_share(fx.file_id, fx.user_a_id, uuid, options, false, false, true) == uuid);
        const auto blocked = public_router.sharing_routes_for_testing().handle_get_shared_file(req, uuid);
        REQUIRE(blocked.code == 409);
        CHECK(crow::json::load(blocked.body)["code"].s() == "GOOGLE_SHARE_DIRECT_ONLY");
        CHECK(google.reads == 0);
        auto response = router.sharing_routes_for_testing().handle_get_shared_file(req, uuid);
        REQUIRE(response.code == 206);
        REQUIRE(response.get_header_value("Content-Range") == "bytes 0-2/21");
        REQUIRE(response.body == "abc");
        REQUIRE(google.reads == 1);
        REQUIRE(fx.scalar_int("SELECT download_count FROM shared_links WHERE share_uuid = $1", uuid) == 1);
        REQUIRE(router.sharing_routes_for_testing().handle_count_shared_download(req, uuid).code == 200);
        REQUIRE(google.revocations == 2);
    }

    SECTION("catalogos refletem a criacao, expiracao e revogacao do link publico") {
        const auto verify_status = [&](bool active) {
            const auto entries = fx.file_mgr.get_user_files_paginated(fx.user_a_id, 10, 0);
            REQUIRE(entries.size() == 1);
            const auto entry = crow::json::load(entries[0].dump());
            REQUIRE(entry["has_active_public_share"].b() == active);

            const auto storage = fx.file_mgr.get_storage_tree(fx.user_a_id, "local", std::nullopt, std::nullopt, 10, 0);
            const auto tree = crow::json::load(storage.dump());
            REQUIRE(tree["files"].size() == 1);
            REQUIRE(tree["files"][0]["has_active_public_share"].b() == active);
        };
        verify_status(false);
        const auto uuid = fx.create_share(R"({"encrypted_name_fdk":"shared_name","expires_in_hours":24})");
        verify_status(true);
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE shared_links SET expires_at = NOW() - INTERVAL '1 hour' WHERE share_uuid = $1",
                     pqxx::params{uuid});
            txn.commit();
        }
        verify_status(false);
        const auto response = fx.list_shares(fx.token_a);
        REQUIRE(response.code == 200);
        REQUIRE_FALSE(crow::json::load(response.body)[0]["is_active"].b());
        fx.shares.revoke_share(uuid, fx.user_a_id);
        verify_status(false);
    }

    SECTION("criacao persiste opcoes e nunca armazena a senha em texto puro") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","expires_in_hours":24,"password":"segredo123","max_downloads":2})");

        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            const auto row = txn.exec(
                "SELECT password_hash, max_downloads, download_count, access_count, "
                "       (expires_at BETWEEN NOW() + INTERVAL '23 hours' AND NOW() + INTERVAL '25 hours') "
                "FROM shared_links WHERE share_uuid = $1",
                pqxx::params{uuid});
            REQUIRE(row.size() == 1);
            const std::string hash = row[0][0].as<std::string>();
            REQUIRE(hash.rfind("$argon2id$", 0) == 0);
            REQUIRE(hash != "segredo123");
            REQUIRE(hash.find("segredo123") == std::string::npos);
            REQUIRE(row[0][1].as<int>() == 2);
            REQUIRE(row[0][2].as<int>() == 0);
            REQUIRE(row[0][3].as<int>() == 0);
            REQUIRE(row[0][4].as<bool>());
            txn.commit();
        }

        const auto list = fx.list_shares(fx.token_a);
        REQUIRE(list.code == 200);
        const auto shares = crow::json::load(list.body);
        REQUIRE(shares);
        REQUIRE(shares.size() == 1);
        REQUIRE(shares[0]["share_id"].s() == uuid);
        REQUIRE(shares[0]["password_protected"].b());
        REQUIRE(shares[0]["max_downloads"].i() == 2);
        REQUIRE(shares[0]["download_count"].i() == 0);
        REQUIRE(shares[0]["access_count"].i() == 0);
        REQUIRE(shares[0]["expires_at"].t() == crow::json::type::String);

        REQUIRE(fx.metadata(uuid).code == 401);
        REQUIRE(fx.metadata(uuid, "errada").code == 401);
        auto ok = fx.metadata(uuid, "segredo123");
        REQUIRE(ok.code == 200);
        REQUIRE(ok.get_header_value("Cache-Control") == "no-store");
        REQUIRE(ok.get_header_value("Pragma") == "no-cache");
        const auto meta = crow::json::load(ok.body);
        REQUIRE(meta);
        REQUIRE(meta["downloads_remaining"].i() == 2);
        REQUIRE(meta["storage_provider"].s() == "local");

        REQUIRE(fx.scalar_int(
            "SELECT access_count FROM shared_links WHERE share_uuid = $1", uuid) == 1);
        REQUIRE(fx.scalar_int(
            "SELECT COUNT(*) FROM share_access_logs WHERE share_id = "
            "(SELECT id FROM shared_links WHERE share_uuid = $1) AND event = 'view'", uuid) == 1);
    }

    SECTION("editar opcoes preserva link, senha, limite e historico") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","password":"segredo123","max_downloads":3})");
        const int original_share_id = fx.share_id_for(uuid);
        REQUIRE(fx.download(uuid, "segredo123", true).code == 200);
        const int original_log_count = fx.scalar_int(
            "SELECT count(*) FROM share_access_logs WHERE share_id = "
            "(SELECT id FROM shared_links WHERE share_uuid = $1)", uuid);
        REQUIRE(original_log_count > 0);

        const auto edit_body = [&](const std::string& options) {
            return "{\"update_share_id\":\"" + uuid + "\"," + options + "}";
        };
        REQUIRE(fx.create_share(edit_body(R"("expires_in_hours":24,"password":"")")) == uuid);
        REQUIRE(fx.share_id_for(uuid) == original_share_id);
        REQUIRE(fx.scalar_int("SELECT max_downloads FROM shared_links WHERE share_uuid = $1", uuid) == 3);
        REQUIRE(fx.scalar_int("SELECT download_count FROM shared_links WHERE share_uuid = $1", uuid) == 1);
        REQUIRE(fx.scalar_int(
            "SELECT count(*) FROM share_access_logs WHERE share_id = "
            "(SELECT id FROM shared_links WHERE share_uuid = $1)", uuid) == original_log_count);
        REQUIRE(fx.metadata(uuid).code == 401);
        REQUIRE(fx.metadata(uuid, "segredo123").code == 200);

        REQUIRE(fx.create_share(edit_body(R"("password":"nova-senha","max_downloads":null)")) == uuid);
        REQUIRE(fx.metadata(uuid, "segredo123").code == 401);
        REQUIRE(fx.metadata(uuid, "nova-senha").code == 200);
    }

    SECTION("opcoes invalidas sao rejeitadas sem alterar o link existente") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","max_downloads":5})");
        const int original_share_id = fx.share_id_for(uuid);

        const std::vector<std::string> invalid_bodies = {
            R"({"encrypted_name_fdk":"n","create_only":true,"expires_in_hours":1.5})",
            R"({"encrypted_name_fdk":"n","create_only":true,"expires_in_hours":0})",
            R"({"encrypted_name_fdk":"n","create_only":true,"expires_in_hours":8761})",
            R"({"encrypted_name_fdk":"n","create_only":true,"max_downloads":0})",
            R"({"encrypted_name_fdk":"n","create_only":true,"max_downloads":-1})",
            R"({"encrypted_name_fdk":"n","create_only":true,"max_downloads":1.5})",
            R"({"encrypted_name_fdk":"n","create_only":true,"password":"a"})",
            R"({"encrypted_name_fdk":"n","create_only":true,"password":"   "})",
            R"({"encrypted_name_fdk":"n","create_only":true,"password":"   a   "})",
            R"({"encrypted_name_fdk":"n","create_only":true,"max_downloads":100001})",
            "{\"update_share_id\":\"" + uuid + "\",\"max_downloads\":-1}",
            std::string(R"({"encrypted_name_fdk":"n","create_only":true,"password":")") + std::string(129, 'a') + R"("})",
        };

        for (const auto& body : invalid_bodies) {
            crow::request req;
            req.url = "/files/" + std::to_string(fx.file_id) + "/share";
            req.method = crow::HTTPMethod::Post;
            req.body = body;
            req.add_header("Authorization", "Bearer " + fx.token_a);
            const auto res = fx.router.sharing_routes_for_testing().handle_share_file(req, fx.file_id);
            REQUIRE(res.code == 400);
        }

        auto conn = fx.pool.acquire_connection();
        pqxx::work txn(*conn);
        const auto rows = txn.exec(
            "SELECT id, share_uuid, max_downloads FROM shared_links WHERE file_id = $1",
            pqxx::params{fx.file_id});
        REQUIRE(rows.size() == 1);
        REQUIRE(rows[0][0].as<int>() == original_share_id);
        REQUIRE(rows[0][1].as<std::string>() == uuid);
        REQUIRE(rows[0][2].as<int>() == 5);
        txn.commit();
    }

    SECTION("contador de downloads e atomico e bloqueia exatamente no limite") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","password":"segredo123","max_downloads":2})");

        REQUIRE(fx.download(uuid, "segredo123", true).code == 200);
        REQUIRE(fx.download(uuid, "segredo123", true).code == 200);
        const auto blocked = fx.download(uuid, "segredo123", true);
        REQUIRE(blocked.code == 410);
        REQUIRE(blocked.body.find("SHARE_DOWNLOAD_LIMIT_REACHED") != std::string::npos);

        REQUIRE(fx.scalar_int(
            "SELECT download_count FROM shared_links WHERE share_uuid = $1", uuid) == 2);
        REQUIRE(fx.scalar_int(
            "SELECT COUNT(*) FROM share_access_logs WHERE share_id = "
            "(SELECT id FROM shared_links WHERE share_uuid = $1) AND event = 'download'", uuid) == 2);
        REQUIRE(fx.metadata(uuid, "segredo123").code == 410);
        REQUIRE(fx.count_download(uuid, "segredo123").code == 410);
    }

    SECTION("endpoint de contagem dedicado consome o limite e registra log") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","password":"segredo123","max_downloads":3})");

        for (int i = 0; i < 3; ++i) {
            const auto res = fx.count_download(uuid, "segredo123");
            REQUIRE(res.code == 200);
            const auto body = crow::json::load(res.body);
            REQUIRE(body);
            REQUIRE(body["counted"].b());
        }
        REQUIRE(fx.count_download(uuid, "segredo123").code == 410);
        REQUIRE(fx.count_download(uuid, "errada").code == 401);

        REQUIRE(fx.scalar_int(
            "SELECT download_count FROM shared_links WHERE share_uuid = $1", uuid) == 3);
        REQUIRE(fx.scalar_int(
            "SELECT COUNT(*) FROM share_access_logs WHERE share_id = "
            "(SELECT id FROM shared_links WHERE share_uuid = $1) AND event = 'download'", uuid) == 3);
    }

    SECTION("ranges sem token de transferencia sao bloqueados apos atingir o limite") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","password":"segredo123","max_downloads":1})");

        REQUIRE(fx.download(uuid, "segredo123", false, "bytes=0-4").code == 206);
        REQUIRE(fx.scalar_int(
            "SELECT download_count FROM shared_links WHERE share_uuid = $1", uuid) == 0);

        REQUIRE(fx.count_download(uuid, "segredo123").code == 200);
        REQUIRE(fx.scalar_int(
            "SELECT download_count FROM shared_links WHERE share_uuid = $1", uuid) == 1);

        REQUIRE(fx.download(uuid, "segredo123", false, "bytes=0-4").code == 410);
        REQUIRE(fx.download(uuid, "segredo123", true).code == 410);
    }

    SECTION("expiracao bloqueia metadados, contagem e download") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","expires_in_hours":24,"password":"segredo123"})");

        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec(
                "UPDATE shared_links SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' "
                "WHERE share_uuid = $1",
                pqxx::params{uuid});
            txn.commit();
        }

        const auto expired_metadata = fx.metadata(uuid, "segredo123");
        REQUIRE(expired_metadata.code == 410);
        REQUIRE(expired_metadata.body.find("SHARE_EXPIRED") != std::string::npos);
        const auto expired_count = fx.count_download(uuid, "segredo123");
        REQUIRE(expired_count.code == 410);
        REQUIRE(expired_count.body.find("SHARE_EXPIRED") != std::string::npos);
        const auto expired_download = fx.download(uuid, "segredo123", true);
        REQUIRE(expired_download.code == 410);
        REQUIRE(expired_download.body.find("SHARE_EXPIRED") != std::string::npos);

        const auto list = fx.list_shares(fx.token_a);
        REQUIRE(list.code == 200);
        REQUIRE(crow::json::load(list.body).size() == 1);
    }

    SECTION("log de acessos e limitado as 50 entradas mais recentes") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name"})");
        const int share_id = fx.share_id_for(uuid);

        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            for (int i = 0; i < 55; ++i) {
                const std::string event = (i % 2 == 0) ? "view" : "download";
                const std::string ip = "10.0." + std::to_string(i) + ".0/24";
                txn.exec(
                    "INSERT INTO share_access_logs (share_id, file_id, event, ip_prefix, created_at) "
                    "VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP - ($5::text || ' minutes')::interval)",
                    pqxx::params{share_id, fx.file_id, event, ip, i});
            }
            txn.commit();
        }

        const auto res = fx.accesses(fx.token_a);
        REQUIRE(res.code == 200);
        const auto body = crow::json::load(res.body);
        REQUIRE(body);
        REQUIRE(body["accesses"].size() == 50);
        REQUIRE(body["accesses"][0]["event"].s() == "view");
        REQUIRE(body["accesses"][0]["ip_prefix"].s() == "10.0.0.0/24");
        REQUIRE(body["accesses"][0]["created_at"].t() == crow::json::type::String);
        REQUIRE(body["accesses"][49]["event"].s() == "download");
        REQUIRE(body["accesses"][49]["ip_prefix"].s() == "10.0.49.0/24");

        REQUIRE(fx.accesses("").code == 401);
        REQUIRE(fx.accesses(fx.token_b).code == 404);
    }

    SECTION("criar após revogar troca o UUID e zera contadores e logs") {
        const std::string old_uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","password":"segredo123","max_downloads":5})");
        REQUIRE(fx.metadata(old_uuid, "segredo123").code == 200);
        REQUIRE(fx.count_download(old_uuid, "segredo123").code == 200);
        crow::request revoke;
        revoke.add_header("Authorization", "Bearer " + fx.token_a);
        REQUIRE(fx.router.sharing_routes_for_testing().handle_revoke_share(revoke, old_uuid).code == 200);

        const std::string new_uuid = fx.create_share(
            R"({"encrypted_name_fdk":"new_name","max_downloads":10})");
        REQUIRE(new_uuid != old_uuid);

        const auto list = fx.list_shares(fx.token_a);
        REQUIRE(list.code == 200);
        const auto shares = crow::json::load(list.body);
        REQUIRE(shares.size() == 1);
        REQUIRE(shares[0]["share_id"].s() == new_uuid);
        REQUIRE(shares[0]["download_count"].i() == 0);
        REQUIRE(shares[0]["access_count"].i() == 0);
        REQUIRE(!shares[0]["password_protected"].b());
        REQUIRE(fx.metadata(old_uuid).code == 404);
        REQUIRE(fx.scalar_int(
            "SELECT COUNT(*) FROM share_access_logs WHERE share_id = "
            "(SELECT id FROM shared_links WHERE file_id = $1::bigint)", std::to_string(fx.file_id)) == 0);
    }

    SECTION("revogar remove o link e os logs em cascata") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name"})");
        REQUIRE(fx.metadata(uuid).code == 200);
        const int share_id = fx.share_id_for(uuid);

        auto conn = fx.pool.acquire_connection();
        pqxx::work count_txn(*conn);
        REQUIRE(count_txn.exec(
            "SELECT COUNT(*) FROM share_access_logs WHERE share_id = $1",
            pqxx::params{share_id})[0][0].as<int>() == 1);

        crow::request revoke;
        revoke.url = "/shares/" + uuid;
        revoke.method = crow::HTTPMethod::Delete;
        revoke.add_header("Authorization", "Bearer " + fx.token_a);
        REQUIRE(fx.router.sharing_routes_for_testing().handle_revoke_share(revoke, uuid).code == 200);

        const auto after = count_txn.exec(
            "SELECT (SELECT COUNT(*) FROM shared_links WHERE id = $1), "
            "       (SELECT COUNT(*) FROM share_access_logs WHERE share_id = $1)",
            pqxx::params{share_id});
        REQUIRE(after[0][0].as<int>() == 0);
        REQUIRE(after[0][1].as<int>() == 0);
        count_txn.commit();

        REQUIRE(fx.metadata(uuid).code == 404);
        REQUIRE(fx.accesses(fx.token_a).code == 200);
        REQUIRE(crow::json::load(fx.accesses(fx.token_a).body)["accesses"].size() == 0);
    }

    SECTION("IP de acesso e truncado em /24 ou /64 e IP invalido vira unknown") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name"})");
        ApiRouter trusted_router(fx.pool, fx.auth, fx.folder_mgr, &fx.file_mgr, &fx.chunker,
                                 nullptr, {}, true);

        auto trusted_metadata = [&](const std::string& forwarded_ip) {
            crow::request req;
            req.url = "/share/" + uuid;
            req.method = crow::HTTPMethod::Get;
            req.add_header("X-Real-IP", forwarded_ip);
            return trusted_router.sharing_routes_for_testing().handle_get_share_metadata(req, uuid);
        };

        REQUIRE(trusted_metadata("203.0.113.77").code == 200);
        REQUIRE(trusted_metadata("2001:db8:abcd:1234:5678:9abc:def0:1").code == 200);
        REQUIRE(trusted_metadata("not-an-ip").code == 200);
        REQUIRE(trusted_metadata("::ffff:192.0.2.42").code == 200);
        REQUIRE(trusted_metadata("2001:db8::1234").code == 200);

        const auto res = fx.accesses(fx.token_a);
        REQUIRE(res.code == 200);
        const auto body = crow::json::load(res.body);
        REQUIRE(body);
        REQUIRE(body["accesses"].size() == 5);
        REQUIRE(body["accesses"][0]["ip_prefix"].s() == "2001:db8::/64");
        REQUIRE(body["accesses"][1]["ip_prefix"].s() == "192.0.2.0/24");
        REQUIRE(body["accesses"][2]["ip_prefix"].s() == "unknown");
        REQUIRE(body["accesses"][3]["ip_prefix"].s() == "2001:db8:abcd:1234::/64");
        REQUIRE(body["accesses"][4]["ip_prefix"].s() == "203.0.113.0/24");
    }

    SECTION("download publico expõe apenas headers CORS necessarios") {
        const std::string uuid = fx.create_share(
            R"({"encrypted_name_fdk":"shared_name","password":"segredo123"})");

        auto res = fx.download(uuid, "segredo123", false, "bytes=0-4");
        REQUIRE(res.code == 206);
        REQUIRE(res.body == "Conte");
        const std::string allow_headers = res.get_header_value("Access-Control-Allow-Headers");
        REQUIRE(allow_headers.find("X-Share-Password-UTF8") != std::string::npos);
        REQUIRE(allow_headers.find("X-Share-Download") != std::string::npos);
        REQUIRE(allow_headers.find("Range") != std::string::npos);
        const std::string expose = res.get_header_value("Access-Control-Expose-Headers");
        REQUIRE(expose.find("Content-Range") != std::string::npos);
        REQUIRE(expose.find("X-Share-Password") == std::string::npos);
    }
}
