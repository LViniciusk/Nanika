#include <catch2/catch_test_macros.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FileManager.hpp"
#include "modules/drive/FolderManager.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "test_helpers.hpp"
#include "utils.hpp"
#include "utils/RandomIds.hpp"
#include <crow_all.h>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

TEST_CASE("API Share - Compartilhamento de Links Publicos", "[api][share][public]") {
    std::string test_dir = "./test_share_links/";
    std::filesystem::create_directories(test_dir);

    std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("O_tiro_te_acertou_e_você_nem_deu_conta", "A_espada_atravessou_e_você_sentiu_nada", &mock_email);
    FileManager file_mgr(pool);
    FolderManager folder_mgr(pool);
    FileChunker chunker(test_dir);
    
    ApiRouter router(pool, auth, folder_mgr, &file_mgr, &chunker);

    int user_a_id = 0;
    int user_b_id = 0;
    int file_a_1_id = 0;
    int file_a_2_id = 0;

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);

        txn.exec("DELETE FROM users WHERE username IN ('share_user_a', 'share_user_b')");

        auto res_a = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('share_user_a', 'share_user_a@test.com', 'hash_a', true) RETURNING id");
        user_a_id = res_a[0][0].as<int>();

        auto res_b = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('share_user_b', 'share_user_b@test.com', 'hash_b', true) RETURNING id");
        user_b_id = res_b[0][0].as<int>();

        auto res_file = txn.exec(
            "INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) "
            "VALUES ($1, 'file_share', 'hash_share', 'mock_fdk', 15, 1, true) RETURNING id",
            pqxx::params{user_a_id}
        );
        file_a_1_id = res_file[0][0].as<int>();

        auto res_file2 = txn.exec(
            "INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) "
            "VALUES ($1, 'file_share2', 'hash_share2', 'mock_fdk2', 15, 1, true) RETURNING id",
            pqxx::params{user_a_id}
        );
        file_a_2_id = res_file2[0][0].as<int>();

        txn.commit();
    }

    std::string file_path = test_dir + std::to_string(file_a_1_id) + ".dat";
    std::ofstream out(file_path, std::ios::binary);
    out << "Conteudo Ultra Secreto Publico";
    out.close();

    std::string token_a = auth.generate_token(static_cast<uint64_t>(user_a_id));
    std::string token_b = auth.generate_token(static_cast<uint64_t>(user_b_id));

    SECTION("Gerar Link: Sucesso") {
        crow::request req;
        req.url = "/files/" + std::to_string(file_a_1_id) + "/share";
        req.method = crow::HTTPMethod::Post;
        req.body = R"({"encrypted_name_fdk":"shared_name","create_only":true})";
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.sharing_routes_for_testing().handle_share_file(req, file_a_1_id);
        REQUIRE(res.code == 200);
        
        auto body = crow::json::load(res.body);
        REQUIRE(body);
        REQUIRE(body.has("share_uuid"));
        std::string generated_uuid = body["share_uuid"].s();
        REQUIRE(generated_uuid.length() > 0);

        auto conn = pool.acquire_connection();
        pqxx::nontransaction txn(*conn);
        auto check = txn.exec(
            "SELECT count(*) FROM shared_links WHERE share_uuid = " + txn.quote(generated_uuid) +
            " AND file_id = " + std::to_string(file_a_1_id)
        );
        REQUIRE(check[0][0].as<int>() == 1);
    }

    SECTION("Gerar Link: encrypted_name_fdk obrigatorio") {
        crow::request req;
        req.method = crow::HTTPMethod::Post;
        req.add_header("Authorization", "Bearer " + token_a);

        const crow::response res = router.sharing_routes_for_testing().handle_share_file(req, file_a_1_id);

        REQUIRE(res.code == 400);
    }

    SECTION("Gerar Link: Segurança IDOR") {
        crow::request req;
        req.url = "/files/" + std::to_string(file_a_1_id) + "/share";
        req.method = crow::HTTPMethod::Post;
        req.body = R"({"encrypted_name_fdk":"shared_name","create_only":true})";
        req.add_header("Authorization", "Bearer " + token_b);

        crow::response res = router.sharing_routes_for_testing().handle_share_file(req, file_a_1_id);
        REQUIRE((res.code == 403 || res.code == 404));
    }

    SECTION("Acessar Link Público: Download com Sucesso") {
        std::string fixed_uuid = "abcdefg";
        
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk) VALUES ($1, $2, $3)",
                     pqxx::params{file_a_1_id, fixed_uuid, "shared_name"});
            txn.commit();
        }

        crow::request req;
        req.url = "/share/" + fixed_uuid;
        req.method = crow::HTTPMethod::Get;

        crow::response res = router.sharing_routes_for_testing().handle_get_shared_file(req, fixed_uuid);
        REQUIRE(res.code == 200);
        REQUIRE(res.body == "Conteudo Ultra Secreto Publico");
        REQUIRE(res.get_header_value("Content-Type") == "application/octet-stream");
    }

    SECTION("Link compartilhado invalida apos soft delete") {
        crow::request req_share;
        req_share.url = "/files/" + std::to_string(file_a_1_id) + "/share";
        req_share.method = crow::HTTPMethod::Post;
        req_share.body = R"({"encrypted_name_fdk":"shared_name","create_only":true})";
        req_share.add_header("Authorization", "Bearer " + token_a);

        crow::response res_share = router.sharing_routes_for_testing().handle_share_file(req_share, file_a_1_id);
        REQUIRE(res_share.code == 200);

        auto body = crow::json::load(res_share.body);
        REQUIRE(body);
        REQUIRE(body.has("share_uuid"));
        std::string generated_uuid = body["share_uuid"].s();

        crow::request req_delete;
        req_delete.url = "/files/" + std::to_string(file_a_1_id);
        req_delete.method = crow::HTTPMethod::Delete;
        req_delete.add_header("Authorization", "Bearer " + token_a);

        crow::response res_delete = router.drive_routes_for_testing().handle_delete_file(req_delete, file_a_1_id);
        REQUIRE(res_delete.code == 200);

        crow::request req_get;
        req_get.url = "/share/" + generated_uuid;
        req_get.method = crow::HTTPMethod::Get;

        crow::response res_get = router.sharing_routes_for_testing().handle_get_shared_file(req_get, generated_uuid);
        REQUIRE(res_get.code == 404);
    }

    SECTION("Acessar Link Público: UUID Invalido") {
        crow::request req;
        req.url = "/share/uuid-que-nao-existe-jamais";
        req.method = crow::HTTPMethod::Get;

        crow::response res = router.sharing_routes_for_testing().handle_get_shared_file(req, "uuid-que-nao-existe-jamais");
        REQUIRE(res.code == 404);
    }

    SECTION("Download Parcial via Link Público (Range: bytes=0-4)") {
        std::string partial_uuid = "partial";

        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk) VALUES ($1, $2, $3)",
                     pqxx::params{file_a_1_id, partial_uuid, "shared_name"});
            txn.commit();
        }

        crow::request req;
        req.url = "/share/" + partial_uuid;
        req.method = crow::HTTPMethod::Get;
        req.add_header("Range", "bytes=0-4");

        crow::response res = router.sharing_routes_for_testing().handle_get_shared_file(req, partial_uuid);
        REQUIRE(res.code == 206);
        REQUIRE(res.body.size() == 5);
        REQUIRE(res.body == "Conte");
        REQUIRE(res.get_header_value("Content-Range").find("bytes 0-4/") != std::string::npos);
        REQUIRE(res.get_header_value("Accept-Ranges") == "bytes");
        std::string expected_cors = Utils::get().get_var("CORS_ORIGIN", "http://localhost:3000");
        REQUIRE(res.get_header_value("Access-Control-Allow-Origin") == expected_cors);

        std::string expose = res.get_header_value("Access-Control-Expose-Headers");
        REQUIRE(expose.find("Content-Range") != std::string::npos);
    }

    SECTION("A17: metadado persistido nao controla header de resposta") {
        const std::vector<std::string> malicious_names = {
            "cr\rname",
            "lf\nname",
            "crlf\r\nname",
            "quote\"name",
            "tab\tname",
            std::string("del") + static_cast<char>(127) + "name"
        };

        for (size_t i = 0; i < malicious_names.size(); ++i) {
            const std::string& malicious_name = malicious_names[i];
            const std::string uuid = "a17-" + std::to_string(i);

            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM shared_links WHERE file_id = $1", pqxx::params{file_a_1_id});
            txn.exec(
                "UPDATE files SET encrypted_name = $1 WHERE id = $2",
                pqxx::params{malicious_name, file_a_1_id}
            );
            txn.exec(
                "INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk) VALUES ($1, $2, $3)",
                pqxx::params{file_a_1_id, uuid, "shared_name"}
            );
            txn.commit();

            crow::request full_req;
            full_req.url = "/share/" + uuid;
            full_req.method = crow::HTTPMethod::Get;
            crow::response full_res = router.sharing_routes_for_testing().handle_get_shared_file(full_req, uuid);

            REQUIRE(full_res.code == 200);
            REQUIRE(full_res.body == "Conteudo Ultra Secreto Publico");
            REQUIRE(full_res.get_header_value("Content-Length") == std::to_string(full_res.body.size()));
            REQUIRE(full_res.get_header_value("Accept-Ranges") == "bytes");

            std::string expected_safe_name = malicious_name;
            for (char& c : expected_safe_name) {
                if (c == '\r' || c == '\n' || c == '"' || static_cast<unsigned char>(c) < 32 || static_cast<unsigned char>(c) == 127) {
                    c = '_';
                }
            }
            REQUIRE(full_res.get_header_value("Content-Disposition") ==
                    "attachment; filename=\"" + expected_safe_name + "\"");

            crow::request range_req;
            range_req.url = "/share/" + uuid;
            range_req.method = crow::HTTPMethod::Get;
            range_req.add_header("Range", "bytes=0-4");
            crow::response range_res = router.sharing_routes_for_testing().handle_get_shared_file(range_req, uuid);

            REQUIRE(range_res.code == 206);
            REQUIRE(range_res.body == "Conte");
            REQUIRE(range_res.get_header_value("Content-Length") == "5");
            REQUIRE(range_res.get_header_value("Content-Range").find("bytes 0-4/") == 0);
            REQUIRE(range_res.get_header_value("Accept-Ranges") == "bytes");

            crow::request metadata_req;
            metadata_req.url = "/share/" + uuid;
            metadata_req.method = crow::HTTPMethod::Get;
            crow::response metadata_res = router.sharing_routes_for_testing().handle_get_share_metadata(metadata_req, uuid);
            REQUIRE(metadata_res.code == 200);
            const auto metadata = crow::json::load(metadata_res.body);
            REQUIRE(metadata);
            REQUIRE(metadata["encrypted_name"].s() == "shared_name");
        }
    }

    SECTION("Proteção Anti-OOM via Link Público (Arquivo > 5MB sem Range)") {
        int file_big_id = 0;
        std::string oom_uuid = "oomgrda";

        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);

            auto big_file_res = txn.exec(
                "INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) "
                "VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
                pqxx::params{user_a_id, "file_share_big", "hash_share_big", "mock_fdk", 5 * 1024 * 1024 + 1, 1, true}
            );
            file_big_id = big_file_res[0][0].as<int>();

            txn.exec("INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk) VALUES ($1, $2, $3)",
                     pqxx::params{file_big_id, oom_uuid, "shared_name"});
            txn.commit();
        }

        std::string big_file_path = test_dir + std::to_string(file_big_id) + ".dat";
        {
            std::ofstream out_big(big_file_path, std::ios::binary);
            REQUIRE(out_big.is_open());
            out_big.seekp(5 * 1024 * 1024);
            out_big.write("X", 1);
            out_big.close();
        }

        // Sem Range → deve bloquear com 400
        crow::request req_no_range;
        req_no_range.url = "/share/" + oom_uuid;
        req_no_range.method = crow::HTTPMethod::Get;

        crow::response res_no_range = router.sharing_routes_for_testing().handle_get_shared_file(req_no_range, oom_uuid);
        REQUIRE(res_no_range.code == 400);

        // Com Range → deve funcionar normalmente com 206
        crow::request req_with_range;
        req_with_range.url = "/share/" + oom_uuid;
        req_with_range.method = crow::HTTPMethod::Get;
        req_with_range.add_header("Range", "bytes=0-100");

        crow::response res_with_range = router.sharing_routes_for_testing().handle_get_shared_file(req_with_range, oom_uuid);
        REQUIRE(res_with_range.code == 206);
    }

    SECTION("Teste de Colisão de Base62 (Partilha de Ficheiro)") {
        std::string token_user_a = auth.generate_token(user_a_id);

        // Mock token for first share (MUST be set AFTER auth token generation to avoid JTI eating it)
        Base62Generator::test_next_token() = "COLLIDE";

        crow::request req_share1;
        req_share1.url = "/files/" + std::to_string(file_a_1_id) + "/share";
        req_share1.method = crow::HTTPMethod::Post;
        
        crow::json::wvalue req_body;
        req_body["encrypted_name_fdk"] = "shared_name_1";
        req_body["create_only"] = true;
        req_share1.body = req_body.dump();

        req_share1.add_header("Authorization", "Bearer " + token_user_a);

        crow::response res1 = router.sharing_routes_for_testing().handle_share_file(req_share1, file_a_1_id);
        REQUIRE(res1.code == 200);

        auto json_res1 = crow::json::load(res1.body);
        std::string share_link1 = json_res1["share_uuid"].s();
        REQUIRE(share_link1.find("COLLIDE") != std::string::npos);

        // For the second share, set the mock token to "COLLIDE" again.
        // The first attempt will throw pqxx::unique_violation, the loop will catch it,
        // and the second attempt will generate a random Base62 token.
        Base62Generator::test_next_token() = "COLLIDE";
        
        crow::request req_share2;
        req_share2.url = "/files/" + std::to_string(file_a_2_id) + "/share";
        req_share2.method = crow::HTTPMethod::Post;
        
        crow::json::wvalue req_body2;
        req_body2["encrypted_name_fdk"] = "shared_name_2";
        req_body2["create_only"] = true;
        req_share2.body = req_body2.dump();
        req_share2.add_header("Authorization", "Bearer " + token_user_a);

        crow::response res2 = router.sharing_routes_for_testing().handle_share_file(req_share2, file_a_2_id);
        REQUIRE(res2.code == 200);

        auto json_res2 = crow::json::load(res2.body);
        std::string share_link2 = json_res2["share_uuid"].s();
        REQUIRE(share_link2.find("COLLIDE") == std::string::npos); // Should have recovered
    }

    SECTION("Rate Limit de Alterações de Compartilhamento (10 por hora)") {
        crow::request req_limit;
        req_limit.url = "/files/" + std::to_string(file_a_1_id) + "/share";
        req_limit.method = crow::HTTPMethod::Post;
        
        crow::json::wvalue req_limit_body;
        req_limit_body["encrypted_name_fdk"] = "shared_name";
        req_limit_body["create_only"] = true;
        req_limit.body = req_limit_body.dump();
        
        std::string token_user_a = auth.generate_token(user_a_id);
        req_limit.add_header("Authorization", "Bearer " + token_user_a);

        const auto created = router.sharing_routes_for_testing().handle_share_file(req_limit, file_a_1_id);
        REQUIRE(created.code == 200);
        const std::string share_id = crow::json::load(created.body)["share_uuid"].s();
        crow::json::wvalue update;
        update["update_share_id"] = share_id;
        update["expires_in_hours"] = 24;
        req_limit.body = update.dump();
        for (int i = 0; i < 9; ++i) {
            crow::response res_loop = router.sharing_routes_for_testing().handle_share_file(req_limit, file_a_1_id);
            REQUIRE(res_loop.code == 200);
        }

        // The 11th should fail with 429
        crow::response res_blocked = router.sharing_routes_for_testing().handle_share_file(req_limit, file_a_1_id);
        REQUIRE(res_blocked.code == 429);
        REQUIRE(res_blocked.body.find("Muitas alteracoes") != std::string::npos);

        // Simulate 1 hour passing
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE shared_links SET last_changed_at = NOW() - INTERVAL '1 hour' - INTERVAL '1 minute' WHERE file_id = $1", pqxx::params{file_a_1_id});
            txn.commit();
        }

        // Now it should work again
        crow::response res_recovered = router.sharing_routes_for_testing().handle_share_file(req_limit, file_a_1_id);
        REQUIRE(res_recovered.code == 200);
    }

    SECTION("Novos Endpoints: Listar, Revogar e Metadados") {
        std::string token_user_a = auth.generate_token(user_a_id);

        // 1. Criar link
        crow::request req_create;
        req_create.url = "/files/" + std::to_string(file_a_1_id) + "/share";
        req_create.method = crow::HTTPMethod::Post;
        req_create.body = R"({"encrypted_name_fdk":"shared_name","create_only":true})";
        req_create.add_header("Authorization", "Bearer " + token_user_a);
        crow::response res_create = router.sharing_routes_for_testing().handle_share_file(req_create, file_a_1_id);
        REQUIRE(res_create.code == 200);

        auto body_create = crow::json::load(res_create.body);
        std::string share_uuid = body_create["share_uuid"].s();

        // 2. Listar links
        crow::request req_list;
        req_list.url = "/files/" + std::to_string(file_a_1_id) + "/shares";
        req_list.method = crow::HTTPMethod::Get;
        req_list.add_header("Authorization", "Bearer " + token_user_a);
        crow::response res_list = router.sharing_routes_for_testing().handle_list_shares(req_list, file_a_1_id);
        REQUIRE(res_list.code == 200);
        auto body_list = crow::json::load(res_list.body);
        REQUIRE(body_list.size() == 1);
        REQUIRE(body_list[0]["share_id"].s() == share_uuid);

        // 3. Obter metadados publicos
        crow::request req_meta;
        req_meta.url = "/share/" + share_uuid;
        req_meta.method = crow::HTTPMethod::Get;
        crow::response res_meta = router.sharing_routes_for_testing().handle_get_share_metadata(req_meta, share_uuid);
        REQUIRE(res_meta.code == 200);
        auto body_meta = crow::json::load(res_meta.body);
        REQUIRE(body_meta["encrypted_name"].s() == "shared_name");
        REQUIRE(body_meta["size_bytes"].i() == 15);

        // 4. Revogar link
        crow::request req_revoke;
        req_revoke.url = "/shares/" + share_uuid;
        req_revoke.method = crow::HTTPMethod::Delete;
        req_revoke.add_header("Authorization", "Bearer " + token_user_a);
        crow::response res_revoke = router.sharing_routes_for_testing().handle_revoke_share(req_revoke, share_uuid);
        REQUIRE(res_revoke.code == 200);

        // 5. Verificar que sumiu da lista
        crow::response res_list2 = router.sharing_routes_for_testing().handle_list_shares(req_list, file_a_1_id);
        REQUIRE(res_list2.code == 200);
        auto body_list2 = crow::json::load(res_list2.body);
        REQUIRE(body_list2.size() == 0);

        // 6. Verificar que metadados publicos retornam 404 agora
        crow::response res_meta2 = router.sharing_routes_for_testing().handle_get_share_metadata(req_meta, share_uuid);
        REQUIRE(res_meta2.code == 404);
    }

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('share_user_a', 'share_user_b')");
        txn.commit();
    }

    std::filesystem::remove_all(test_dir);
}

TEST_CASE("API Share - Google Drive suporta compartilhamento publico com permissao anyoneWithLink", "[api][share][google-drive]") {
    const std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("share_google_pepper", "share_google_secret", &mock_email);
    FileManager file_mgr(pool);
    FolderManager folder_mgr(pool);
    FileChunker chunker("./test_share_google_disabled/");
    MockGoogleDriveService gdrive(pool);
    ApiRouter router(pool, auth, folder_mgr, &file_mgr, &chunker, &gdrive);

    int user_id = 0;
    int storage_id = 0;
    int google_file_id = 0;
    int google_file_without_external_id = 0;
    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username = 'share_google_disabled_user'");
        const auto user = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('share_google_disabled_user', 'share-google-disabled@test.com', 'hash', true) RETURNING id"
        );
        user_id = user[0][0].as<int>();
        const auto storage = txn.exec(
            "INSERT INTO user_external_storages (user_id, provider, account_email, refresh_token, root_folder_id) "
            "VALUES ($1, 'google_drive', 'share-google@test.com', 'enc_refresh', 'root_folder_1') RETURNING id",
            pqxx::params{user_id}
        );
        storage_id = storage[0][0].as<int>();
        const auto google_file = txn.exec(
            "INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, "
            "is_upload_complete, storage_provider, external_file_id, external_storage_id) "
            "VALUES ($1, 'google_ciphertext', 'google_hash', 'google_fdk', 32, 0, true, 'google_drive', 'external-id', $2) RETURNING id",
            pqxx::params{user_id, storage_id}
        );
        google_file_id = google_file[0][0].as<int>();
        const auto google_file_without_id = txn.exec(
            "INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, "
            "is_upload_complete, storage_provider) "
            "VALUES ($1, 'google_ciphertext_2', 'google_hash_2', 'google_fdk_2', 32, 0, true, 'google_drive') RETURNING id",
            pqxx::params{user_id}
        );
        google_file_without_external_id = google_file_without_id[0][0].as<int>();
        txn.commit();
    }

    struct Cleanup {
        DatabasePool& pool;
        int user_id;
        ~Cleanup() {
            Base62Generator::test_next_token().clear();
            try {
                auto conn = pool.acquire_connection();
                pqxx::work txn(*conn);
                txn.exec("DELETE FROM users WHERE id = $1", pqxx::params{user_id});
                txn.commit();
                std::filesystem::remove_all("./test_share_google_disabled/");
            } catch (...) {}
        }
    } cleanup{pool, user_id};

    const std::string token = auth.generate_token(static_cast<uint64_t>(user_id));

    SECTION("criacao libera permissao publica no Google Drive, retorna metadados com external_file_id e revoga ao excluir link") {
        set_test_environment("GOOGLE_PUBLIC_API_KEY", "test_public_api_key_123");
        crow::request req;
        req.method = crow::HTTPMethod::Post;
        req.add_header("Authorization", "Bearer " + token);
        req.body = R"({"encrypted_name_fdk":"google-shared-name","create_only":true})";

        const crow::response response = router.sharing_routes_for_testing().handle_share_file(req, google_file_id);
        REQUIRE(response.code == 200);
        REQUIRE(gdrive.set_public_permission_requests == 1);
        REQUIRE(gdrive.last_permission_file_id == "external-id");

        const auto body = crow::json::load(response.body);
        REQUIRE(body);
        const std::string share_uuid = body["share_uuid"].s();
        REQUIRE_FALSE(share_uuid.empty());

        crow::request meta_req;
        meta_req.method = crow::HTTPMethod::Get;
        const crow::response meta_res = router.sharing_routes_for_testing().handle_get_share_metadata(meta_req, share_uuid);
        REQUIRE(meta_res.code == 200);
        const auto meta_body = crow::json::load(meta_res.body);
        REQUIRE(meta_body);
        REQUIRE(meta_body["storage_provider"].s() == "google_drive");
        REQUIRE(meta_body["external_file_id"].s() == "external-id");
        REQUIRE(meta_body["google_api_key"].s() == "test_public_api_key_123");

        crow::request revoke_req;
        revoke_req.method = crow::HTTPMethod::Delete;
        revoke_req.add_header("Authorization", "Bearer " + token);
        const crow::response revoke_res = router.sharing_routes_for_testing().handle_revoke_share(revoke_req, share_uuid);
        REQUIRE(revoke_res.code == 200);
        REQUIRE(gdrive.revoke_public_permission_requests == 1);
    }

    SECTION("criacao bloqueia Google sem external_file_id ou external_storage_id") {
        crow::request req;
        req.method = crow::HTTPMethod::Post;
        req.body = R"({"encrypted_name_fdk":"ciphertext","create_only":true})";
        req.add_header("Authorization", "Bearer " + token);
        const crow::response response = router.sharing_routes_for_testing().handle_share_file(req, google_file_without_external_id);
        REQUIRE(response.code == 422);
    }

    SECTION("criacao bloqueia Google quando GoogleDriveService nao esta disponivel") {
        ApiRouter router_without_gdrive(pool, auth, folder_mgr, &file_mgr, &chunker, nullptr);
        crow::request req;
        req.method = crow::HTTPMethod::Post;
        req.body = R"({"encrypted_name_fdk":"ciphertext","create_only":true})";
        req.add_header("Authorization", "Bearer " + token);

        const crow::response response = router_without_gdrive.sharing_routes_for_testing().handle_share_file(req, google_file_id);

        REQUIRE(response.code == 422);
    }

    SECTION("Repositorio de compartilhamento rejeita Google Drive incompleto sem external_file_id") {
        try {
            nanika::sharing::Repository(pool).share_file(static_cast<uint64_t>(google_file_without_external_id), static_cast<uint64_t>(user_id), "ciphertext");
            FAIL("Repositorio aceitou compartilhamento publico do Google Drive sem external_file_id");
        } catch (const std::runtime_error& error) {
            REQUIRE(std::string(error.what()) == "SHARING_UNSUPPORTED_PROVIDER");
        }
    }

}
