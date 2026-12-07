#include <catch2/catch_test_macros.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/drive/FileManager.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "test_helpers.hpp"
#include <crow_all.h>

TEST_CASE("API Upload Resume - Listagem de Chunks Enviados", "[api][upload][resume]") {
    std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("Eu_sou_eterno_aceita", "a_jovem_promessa", &mock_email);
    FolderManager folder_mgr(pool);
    FileManager file_mgr(pool);
    FileChunker chunker("test_chunks_dir");
    
    ApiRouter router(pool, auth, folder_mgr, &file_mgr, &chunker);

    int user_a_id = 0;
    int user_b_id = 0;

    int file_complete_id = 0;
    int file_empty_id = 0;
    int file_partial_id = 0;

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);

        txn.exec("CREATE TABLE IF NOT EXISTS file_chunks (id SERIAL PRIMARY KEY, file_id INT REFERENCES files(id) ON DELETE CASCADE, chunk_index INT NOT NULL, UNIQUE(file_id, chunk_index));");

        txn.exec("DELETE FROM users WHERE username IN ('resume_user_A', 'resume_user_B')");
        
        auto res_a = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('resume_user_A', 'resume_user_A@test.com', 'hash_a', true) RETURNING id");
        user_a_id = res_a[0][0].as<int>();

        auto res_b = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('resume_user_B', 'resume_user_B@test.com', 'hash_b', true) RETURNING id");
        user_b_id = res_b[0][0].as<int>();
        

        auto res_folder = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, $2, $3) RETURNING id", pqxx::params{user_a_id, "resume_folder", "hash_folder"});
        
        int folder_a_id = res_folder[0][0].as<int>();


        auto res_file1 = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, folder_a_id, "file_comp", "fc", "mock_fdk", 1000, 5, true});
        file_complete_id = res_file1[0][0].as<int>();



        auto res_file2 = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, folder_a_id, "file_empty", "fe", "mock_fdk", 1000, 5, false});

        file_empty_id = res_file2[0][0].as<int>();


        auto res_file3 = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, folder_a_id, "file_part", "fp", "mock_fdk", 1000, 5, false});

        file_partial_id = res_file3[0][0].as<int>();


        txn.exec("INSERT INTO file_chunks (file_id, chunk_index) VALUES ($1, $2), ($1, $3), ($1, $4)", pqxx::params{file_partial_id, 0, 1, 3});

        txn.commit();
    }

    std::string token_a = auth.generate_token(static_cast<uint64_t>(user_a_id));
    std::string token_b = auth.generate_token(static_cast<uint64_t>(user_b_id));

    SECTION("Sem Token") {
        crow::request req;
        req.url = "/files/" + std::to_string(file_partial_id) + "/uploaded-chunks";
        
        crow::response res = router.drive_routes_for_testing().handle_get_uploaded_chunks(req, file_partial_id);
        
        REQUIRE(res.code == 401);
    }

    SECTION("Arquivo Inexistente") {
        crow::request req;
        req.url = "/files/999999/uploaded-chunks";
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_uploaded_chunks(req, 999999);
        
        REQUIRE(res.code == 404);
    }

    SECTION("Acesso Negado (Roubo de Arquivo)") {
        crow::request req;
        req.url = "/files/" + std::to_string(file_partial_id) + "/uploaded-chunks";
        req.add_header("Authorization", "Bearer " + token_b); 
        
        crow::response res = router.drive_routes_for_testing().handle_get_uploaded_chunks(req, file_partial_id);
        
        bool is_forbidden_or_not_found = (res.code == 403 || res.code == 404);
        REQUIRE(is_forbidden_or_not_found == true);
    }

    SECTION("Arquivo Ja Finalizado") {
        crow::request req;
        req.url = "/files/" + std::to_string(file_complete_id) + "/uploaded-chunks";
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_uploaded_chunks(req, file_complete_id);
        
        REQUIRE(res.code == 400);
    }

    SECTION("Sucesso - Nenhum Chunk Enviado") {
        crow::request req;
        req.url = "/files/" + std::to_string(file_empty_id) + "/uploaded-chunks";
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_uploaded_chunks(req, file_empty_id);
        
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body.has("uploaded_chunks"));
        auto uploaded_chunks = body["uploaded_chunks"];
        auto chunks_list = uploaded_chunks.lo();
        REQUIRE(chunks_list.size() == 0); 
    }

    SECTION("Sucesso - Upload Parcial (Resume)") {
        crow::request req;
        req.url = "/files/" + std::to_string(file_partial_id) + "/uploaded-chunks";
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_uploaded_chunks(req, file_partial_id);
        
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body.has("uploaded_chunks"));
        auto uploaded_chunks = body["uploaded_chunks"];
        auto chunks_list = uploaded_chunks.lo();
        
        REQUIRE(chunks_list.size() == 3);

        std::vector<int> found_chunks;
        for (const auto& c : chunks_list) {
            found_chunks.push_back(c.i());
        }

        REQUIRE(std::find(found_chunks.begin(), found_chunks.end(), 0) != found_chunks.end());
        REQUIRE(std::find(found_chunks.begin(), found_chunks.end(), 1) != found_chunks.end());
        REQUIRE(std::find(found_chunks.begin(), found_chunks.end(), 3) != found_chunks.end());
    }


    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('resume_user_A', 'resume_user_B')");
        txn.commit();
    }
}

TEST_CASE("API Upload Resume - Listagem de Uploads Pendentes", "[api][upload][pending]") {
    std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("Eu_sou_eterno_aceita", "a_jovem_promessa", &mock_email);
    FolderManager folder_mgr(pool);
    FileManager file_mgr(pool);
    FileChunker chunker("test_chunks_dir");
    
    ApiRouter router(pool, auth, folder_mgr, &file_mgr, &chunker);

    int user_a_id = 0;
    int user_b_id = 0;

    int file_complete_id = 0;
    int file_empty_id = 0;
    int file_partial_id = 0;

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);

        txn.exec("CREATE TABLE IF NOT EXISTS file_chunks (id SERIAL PRIMARY KEY, file_id INT REFERENCES files(id) ON DELETE CASCADE, chunk_index INT NOT NULL, UNIQUE(file_id, chunk_index));");

        txn.exec("DELETE FROM users WHERE username IN ('pending_user_A', 'pending_user_B')");
        
        auto res_a = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('pending_user_A', 'pending_user_A@test.com', 'hash_a', true) RETURNING id");
        user_a_id = res_a[0][0].as<int>();

        auto res_b = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('pending_user_B', 'pending_user_B@test.com', 'hash_b', true) RETURNING id");
        user_b_id = res_b[0][0].as<int>();
        
        auto res_folder = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, $2, $3) RETURNING id", pqxx::params{user_a_id, "pending_folder", "hash_folder"});
        int folder_a_id = res_folder[0][0].as<int>();

        auto res_file1 = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, folder_a_id, "file_comp", "fc2", "mock_fdk", 1000, 5, true});
        file_complete_id = res_file1[0][0].as<int>();

        auto res_file2 = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, folder_a_id, "file_empty", "fe2", "mock_fdk", 1000, 5, false});
        file_empty_id = res_file2[0][0].as<int>();

        auto res_file3 = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, uploaded_chunks_count, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id", pqxx::params{user_a_id, folder_a_id, "file_part", "fp2", "mock_fdk", 1000, 5, 3, false});
        file_partial_id = res_file3[0][0].as<int>();

        txn.exec("INSERT INTO file_chunks (file_id, chunk_index) VALUES ($1, $2), ($1, $3), ($1, $4)", pqxx::params{file_partial_id, 0, 1, 3});
        txn.exec("UPDATE users SET used_storage_bytes = 3000 WHERE id = $1", pqxx::params{user_a_id});

        txn.commit();
    }

    std::string token_a = auth.generate_token(static_cast<uint64_t>(user_a_id));
    std::string token_b = auth.generate_token(static_cast<uint64_t>(user_b_id));

    SECTION("Sem Token") {
        crow::request req;
        req.url = "/pending-uploads";
        
        crow::response res = router.drive_routes_for_testing().handle_get_pending_uploads(req);
        
        REQUIRE(res.code == 401);
    }

    SECTION("Sucesso - Retorna apenas arquivos com upload incompleto do usuario") {
        crow::request req;
        req.url = "/pending-uploads";
        req.url_params = crow::query_string("?limit=200&offset=0");
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_pending_uploads(req);
        
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body.has("pending_uploads"));
        auto pending_node = body["pending_uploads"];
        auto pending = pending_node.lo();
        
        REQUIRE(pending.size() == 2); 

        bool found_empty = false;
        bool found_partial = false;

        for (const auto& item : pending) {
            int id = item["id"].i();
            if (id == file_empty_id) {
                found_empty = true;
                REQUIRE(item["uploaded_chunks_count"].i() == 0);
            } else if (id == file_partial_id) {
                found_partial = true;
                REQUIRE(item["uploaded_chunks_count"].i() == 3);
                REQUIRE(item["total_chunks"].i() == 5);
            }
        }

        REQUIRE(found_empty == true);
        REQUIRE(found_partial == true);
    }

    SECTION("Usuario sem uploads pendentes") {
        crow::request req;
        req.url = "/pending-uploads";
        req.url_params = crow::query_string("?limit=200&offset=0");
        req.add_header("Authorization", "Bearer " + token_b);
        
        crow::response res = router.drive_routes_for_testing().handle_get_pending_uploads(req);
        
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body.has("pending_uploads"));
        auto pending_node = body["pending_uploads"];
        REQUIRE(pending_node.lo().size() == 0);
    }

    SECTION("Paginação explícita divide uploads pendentes sem duplicar itens") {
        crow::request req;
        req.add_header("Authorization", "Bearer " + token_a);
        req.url_params = crow::query_string("?limit=1&offset=0");
        const auto first = router.drive_routes_for_testing().handle_get_pending_uploads(req);
        REQUIRE(first.code == 200);
        const auto page = crow::json::load(first.body);
        REQUIRE(page["pending_uploads"].size() == 1);
        REQUIRE(page["has_more"].b());

        req.url_params = crow::query_string("?limit=1&offset=1");
        const auto second = router.drive_routes_for_testing().handle_get_pending_uploads(req);
        REQUIRE(second.code == 200);
        const auto last = crow::json::load(second.body);
        REQUIRE(last["pending_uploads"].size() == 1);
        REQUIRE(last["pending_uploads"][0]["id"].u() != page["pending_uploads"][0]["id"].u());
        REQUIRE_FALSE(last["has_more"].b());

        for (const auto* query : {"?offset=0", "?limit=0", "?limit=5001", "?limit=1&offset=-1", "?limit=1suffix"}) {
            req.url_params = crow::query_string(query);
            REQUIRE(router.drive_routes_for_testing().handle_get_pending_uploads(req).code == 400);
        }
    }

    SECTION("Cancelar remove o upload pendente, o ciphertext e a reserva de quota") {
        const auto cancel = [&](int file_id, const std::string& bearer) {
            crow::request req;
            req.method = crow::HTTPMethod::Delete;
            if (!bearer.empty()) req.add_header("Authorization", "Bearer " + bearer);
            return router.drive_routes_for_testing().handle_cancel_pending_local_upload(req, file_id).code;
        };
        REQUIRE(chunker.write_chunk(file_partial_id, 0, "ciphertext"));
        REQUIRE(cancel(file_partial_id, "") == 401);
        REQUIRE(cancel(file_partial_id, token_b) == 404);
        REQUIRE(cancel(file_complete_id, token_a) == 409);
        REQUIRE(cancel(file_partial_id, token_a) == 204);
        REQUIRE(cancel(file_partial_id, token_a) == 404);
        REQUIRE_FALSE(chunker.try_get_file_size(file_partial_id).has_value());

        const auto pending = file_mgr.get_pending_uploads(user_a_id, 10, 0);
        REQUIRE(pending.size() == 1);
        const auto remaining = crow::json::load(pending[0].dump());
        REQUIRE(remaining["id"].i() == file_empty_id);
        REQUIRE(file_mgr.can_user_download(file_complete_id, user_a_id));
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        const auto quota = txn.exec("SELECT used_storage_bytes FROM users WHERE id = $1", pqxx::params{user_a_id});
        REQUIRE(quota[0][0].as<int>() == 2000);
        const auto chunks = txn.exec("SELECT count(*) FROM file_chunks WHERE file_id = $1", pqxx::params{file_partial_id});
        REQUIRE(chunks[0][0].as<int>() == 0);
    }

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('pending_user_A', 'pending_user_B')");
        txn.commit();
    }
}
