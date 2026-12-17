#include "modules/drive/catalog_mutations.hpp"
#include <catch2/catch_test_macros.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/drive/FileManager.hpp"
#include "test_helpers.hpp"
#include <crow_all.h>

TEST_CASE("API Tree - Sincronização do Drive", "[api][tree]") {
    std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("Confeso_que_hoje_eu_te_amo_muito_mais_que_ontem", "carai_a_dois_meses_atras_eu_nem_usava_emoji", &mock_email);
    FolderManager folder_mgr(pool);
    FileManager file_mgr(pool);
    
    ApiRouter router(pool, auth, folder_mgr, &file_mgr);

    int user_a_id = 0;
    int user_b_id = 0;
    uint64_t first_file_id = 0;
    uint64_t second_file_id = 0;

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('tree_user_A', 'tree_user_B')");
        
        auto res_a = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('tree_user_A', 'tree_user_A@test.com', 'hash_a', true) RETURNING id");
        user_a_id = res_a[0][0].as<int>();

        auto res_b = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('tree_user_B', 'tree_user_B@test.com', 'hash_b', true) RETURNING id");
        user_b_id = res_b[0][0].as<int>();
        

        auto f1_a = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, $2, $3) RETURNING id", pqxx::params{user_a_id, "root1_enc", "hash1"});
        int f1_a_id = f1_a[0][0].as<int>();
        
        auto f2_a = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash, parent_id) VALUES ($1, $2, $3, $4) RETURNING id", pqxx::params{user_a_id, "sub1_enc", "hash2", f1_a_id});
        int f2_a_id = f2_a[0][0].as<int>();

        auto f3_a = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, $2, $3) RETURNING id", pqxx::params{user_a_id, "root2_enc", "hash3"});
        int f3_a_id = f3_a[0][0].as<int>();


        auto f1_b = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, $2, $3) RETURNING id", pqxx::params{user_b_id, "b_root_enc", "hashb"});
        int f1_b_id = f1_b[0][0].as<int>();


        first_file_id = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, f1_a_id, "file1_a", "fhash1", "mock_fdk", 100, 1, true}).one_field().as<uint64_t>();
        second_file_id = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, f2_a_id, "file2_a", "fhash2", "mock_fdk", 200, 1, true}).one_field().as<uint64_t>();
        txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", pqxx::params{user_a_id, f3_a_id, "file3_a", "fhash3", "mock_fdk", 300, 1, true});


        txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", pqxx::params{
            user_a_id, f1_a_id, "ghost_a", "fhash_ghost", "mock_fdk", 400, 1, false});


        txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", pqxx::params{
            user_b_id, f1_b_id, "file1_b", "fhash_b1", "mock_fdk", 100, 1, true});
        txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", pqxx::params{
            user_b_id, f1_b_id, "file2_b", "fhash_b2", "mock_fdk", 200, 1, true});

        txn.commit();
    }

    std::string token_a = auth.generate_token(static_cast<uint64_t>(user_a_id));
    std::string token_b = auth.generate_token(static_cast<uint64_t>(user_b_id));

    auto catalog = [&](const std::string& token, const std::string& since = "") {
        crow::request req;
        req.url = "/tree?since=" + since;
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token);
        auto res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 200);
        return crow::json::load(res.body);
    };

    SECTION("Revisao isola contas, ignora rollback e inclui remocoes") {
        const std::string start = catalog(token_a)["revision"].s();
        REQUIRE_FALSE(catalog(token_b, start).has("delta"));
        REQUIRE_FALSE(catalog(token_a, "invalid").has("delta"));
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET encrypted_name='aborted' WHERE id=$1", pqxx::params{first_file_id});
        }
        auto empty = catalog(token_a, start);
        REQUIRE(empty["delta"].b());
        REQUIRE(empty["changed_files"].size() == 0);
        REQUIRE(empty["folders"].size() == 0);
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET encrypted_name='edited' WHERE id=$1", pqxx::params{first_file_id});
            txn.exec("DELETE FROM files WHERE id=$1", pqxx::params{second_file_id});
            txn.exec("UPDATE folders SET deleted_at=now() WHERE user_id=$1 AND name_hash='hash2'", pqxx::params{user_a_id});
            txn.commit();
        }
        auto delta = catalog(token_a, start);
        REQUIRE(delta["changed_files"].size() == 2);
        REQUIRE(delta["files"].size() == 1);
        REQUIRE(delta["files"][0]["encrypted_name"].s() == "edited");
        REQUIRE(delta["changed_folders"].size() == 1);
        REQUIRE(delta["folders"].size() == 0);
        REQUIRE(catalog(token_a, delta["revision"].s())["changed_files"].size() == 0);
    }

    SECTION("Alteracao grande invalida a revisao sem truncamento") {
        const std::string start = catalog(token_a)["revision"].s();
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) SELECT $1, 'new', 'x'||i FROM generate_series(1,501) i", pqxx::params{user_a_id});
            txn.commit();
        }
        auto page = catalog(token_a, start);
        REQUIRE_FALSE(page.has("delta"));
        REQUIRE(page["folders"].size() == 504);
    }

    SECTION("Expiracao sem escrita, upload incompleto e historico podado") {
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO shared_links(file_id, share_uuid, encrypted_name_fdk, expires_at) "
                     "VALUES ($1,'revTest','name',now()-interval '2 seconds')",pqxx::params{first_file_id});
            txn.commit();
        }
        const std::string stamp = catalog(token_a)["revision"].s();
        auto expired = catalog(token_a, stamp.substr(0, 37) + "1");
        REQUIRE(expired["delta"].b());
        REQUIRE(expired["files"].size() == 1);
        REQUIRE_FALSE(expired["files"][0]["has_active_public_share"].b());
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET encrypted_name='pending' WHERE user_id=$1 AND NOT is_upload_complete", pqxx::params{user_a_id});
            txn.commit();
        }
        REQUIRE(catalog(token_a, stamp)["changed_files"].size() == 0);
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("SELECT drive_log($1,'files',ARRAY[$2::bigint]) FROM generate_series(1,580)", pqxx::params{user_a_id,first_file_id});
            txn.commit();
        }
        REQUIRE_FALSE(catalog(token_a, stamp).has("delta"));
    }

    SECTION("Mutacoes atomicas com arquivos e pastas, isolamento e conflitos") {
        using nanika::drive::mutate_batch;
        auto run = [&](const std::string& body) { return mutate_batch(pool,user_a_id,body).code; };
        auto read_name = [&]() {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            return txn.exec("SELECT encrypted_name FROM files WHERE id=$1",pqxx::params{first_file_id}).one_field().as<std::string>();
        };
        const auto file = std::to_string(first_file_id);
        const auto second = std::to_string(second_file_id);
        const std::string folder = std::to_string(catalog(token_a)["folders"][0]["id"].i());
        const std::string rename = R"({"action":"rename","items":[{"kind":"file","id":)" + file +
            R"(,"previous_encrypted_name":"file1_a","encrypted_name":"new","name_hash":"h_new"},)";
        const std::string rename_folder = R"({"kind":"folder","id":)" + folder +
            R"(,"previous_encrypted_name":"wrong","encrypted_name":"new2","name_hash":"h_new2"}]})";
        REQUIRE(run(rename+rename_folder)==409);
        REQUIRE(read_name()=="file1_a");
        auto success=rename+R"({"kind":"file","id":)" + second +
            R"(,"previous_encrypted_name":"file2_a","encrypted_name":"edited","name_hash":"edited"}]})";
        REQUIRE(mutate_batch(pool,user_b_id,success).code==404);
        REQUIRE(run(success)==200);
        REQUIRE(read_name()=="new");
        REQUIRE(run(success)==409);
        const auto row=R"({"kind":"file","id":)"+file+R"(,"previous_encrypted_name":"new"})";
        const auto move=R"({"action":"move","target":null,"items":[)"+row+",";
        REQUIRE(run(move+row+"]}")==400);
        REQUIRE(run(move+R"({"kind":"file","id":)"+second+R"(,"previous_encrypted_name":"edited"}]})")==200);
        REQUIRE(run(R"({"action":"move","target":null,"items":[{"id":0,"kind":"file"}]})")==400);
        REQUIRE(run(R"({"action":"restore","items":[]})")==400);
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET deleted_at=now() WHERE id IN ($1,$2)",pqxx::params{first_file_id,second_file_id});
            txn.commit();
        }
        const auto restore=R"({"action":"restore","items":[{"kind":"file","id":)"+file+R"(},{"kind":"file","id":)"+second+"}]}";
        REQUIRE(run(restore)==200);
        REQUIRE(catalog(token_a)["files"].size()==3);
    }

    SECTION("Sem Token") {
        crow::request req;
        req.url = "/tree";
        
        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        
        REQUIRE(res.code == 401);
    }

    SECTION("Sem Parametros de Paginacao") {
        crow::request req;
        req.url = "/tree";
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        

        REQUIRE(res.code == 200);
    }

    SECTION("Sucesso - Paginacao Pagina 1") {
        crow::request req;
        req.url = "/tree?file_limit=2&after_id=0";

        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body.has("folders"));
        REQUIRE(body.has("files"));
        REQUIRE(body.has("has_more"));
        
        REQUIRE(body["folders"].size() == 3);
        
        REQUIRE(body["files"].size() == 2);
        REQUIRE(body["has_more"].b());
    }

    SECTION("A paginação usa somente o cursor do último arquivo") {
        crow::request req;
        req.add_header("Authorization", "Bearer " + token_a);
        req.url_params = crow::query_string("?file_limit=2&after_id=0");
        const auto first = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(first.code == 200);
        const auto page = crow::json::load(first.body);
        REQUIRE(page["files"].size() == 2);
        REQUIRE(page["has_more"].b());

        const auto cursor = page["files"][1]["id"].u();
        req.url_params = crow::query_string("?file_limit=2&include_folders=false&after_id=" +
                                            std::to_string(cursor));
        const auto next = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(next.code == 200);
        const auto second_page = crow::json::load(next.body);
        REQUIRE(second_page["files"].size() == 1);
        REQUIRE(second_page["files"][0]["id"].u() > cursor);
        REQUIRE_FALSE(second_page["has_more"].b());

        for (const auto* query : {"?after_id=-1", "?file_offset=100", "?file_offset=0&after_id=0", "?limit=100&offset=0"}) {
            req.url_params = crow::query_string(query);
            REQUIRE(router.drive_routes_for_testing().handle_get_tree(req).code == 400);
        }
    }

    SECTION("Sucesso - Paginacao Pagina 2") {
        crow::request req;
        req.url = "/tree?file_limit=2&after_id=" + std::to_string(second_file_id);
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body.has("folders"));
        REQUIRE(body.has("files"));
        REQUIRE(body.has("has_more"));
        
        REQUIRE(body["folders"].size() == 3);
        
        REQUIRE(body["files"].size() == 1);
        REQUIRE_FALSE(body["has_more"].b());
    }

    SECTION("Paginacao sem pastas explicita a autoridade da consulta") {
        crow::request req;
        req.url = "/tree?file_limit=2&include_folders=false&after_id=" + std::to_string(second_file_id);
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body["folders"].size() == 0);
        REQUIRE(body["files"].size() == 1);
        REQUIRE_FALSE(body["has_more"].b());
    }

    SECTION("Paginacao com pastas explicitas preserva o contrato") {
        crow::request req;
        req.url = "/tree?file_limit=2&include_folders=true&after_id=" + std::to_string(second_file_id);
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body["folders"].size() == 3);
        REQUIRE(body["files"].size() == 1);
        REQUIRE_FALSE(body["has_more"].b());
    }

    SECTION("Limite exato nao inventa uma pagina seguinte") {
        crow::request req;
        req.url = "/tree?file_limit=2&after_id=" + std::to_string(first_file_id);
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body["files"].size() == 2);
        REQUIRE_FALSE(body["has_more"].b());
    }

    SECTION("Booleano de pastas invalido") {
        crow::request req;
        req.url = "/tree?include_folders=yes";
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 400);
    }

    SECTION("A página rejeita limites fora do contrato") {
        crow::request req;
        req.add_header("Authorization", "Bearer " + token_a);
        for (const auto* query : {"?file_limit=0", "?file_limit=501", "?file_limit=2bytes"}) {
            req.url_params = crow::query_string(query);
            REQUIRE(router.drive_routes_for_testing().handle_get_tree(req).code == 400);
        }
    }

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('tree_user_A', 'tree_user_B')");
        txn.commit();
    }
}
