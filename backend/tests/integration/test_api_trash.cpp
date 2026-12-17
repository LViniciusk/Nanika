#include <catch2/catch_test_macros.hpp>
#include <catch2/generators/catch_generators.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/drive/FileManager.hpp"
#include "test_helpers.hpp"
#include <crow_all.h>




TEST_CASE("API de Lixeira (Soft Delete)", "[api][trash]") {
    std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("Tô_aqui_pra_te_mandar_a_primeira_mensagem_de_hoje", "coincidencia_foi_pra_ti_a_ultima_de_ontem", &mock_email);
    FolderManager folder_mgr(pool);
    FileManager file_mgr(pool);

    ApiRouter router(pool, auth, folder_mgr, &file_mgr);

    std::string test_username_1 = "trash_user_1_" + std::to_string(rand());
    std::string test_username_2 = "trash_user_2_" + std::to_string(rand());
    int fake_user_id = 0;
    int other_user_id = 0;
    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        
        txn.exec("DELETE FROM users WHERE username LIKE 'trash_user_%'");

        auto res1 = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('" + test_username_1 + "', '" + test_username_1 + "@test.com', 'hash_1', true) RETURNING id"
        );
        fake_user_id = res1[0][0].as<int>();

        auto res2 = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('" + test_username_2 + "', '" + test_username_2 + "@test.com', 'hash_2', true) RETURNING id"
        );
        other_user_id = res2[0][0].as<int>();
        
        txn.commit();
    }

    std::string valid_token = auth.generate_token(static_cast<uint64_t>(fake_user_id));
    std::string other_token = auth.generate_token(static_cast<uint64_t>(other_user_id));

    auto create_test_folder = [&](const std::string& token, int parent_id = -1) -> int {
        crow::request req;
        req.add_header("Authorization", "Bearer " + token);
        std::string unique_hash = "hash_x_" + std::to_string(rand());
        if (parent_id == -1) {
            req.body = R"({"encrypted_name": "folder_x", "name_hash": ")" + unique_hash + R"("})";
        } else {
            req.body = R"({"encrypted_name": "folder_x", "name_hash": ")" + unique_hash + R"(", "parent_id": )" + std::to_string(parent_id) + "}";
        }
        crow::response res = router.drive_routes_for_testing().handle_create_folder(req);
        if (res.code == 201) {
            auto body = crow::json::load(res.body);
            return body["id"].i();
        }
        return -1;
    };

    SECTION("Paginas da lixeira separam cursores e antecipam a pasta atual") {
        const int first = create_test_folder(valid_token);
        const int second = create_test_folder(valid_token);
        const int child = create_test_folder(valid_token,second);
        const int other = create_test_folder(other_token);
        REQUIRE(other > child);
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE folders SET deleted_at=now() WHERE user_id IN ($1,$2)",pqxx::params{fake_user_id,other_user_id});
            txn.commit();
        }
        const auto page=[&](std::string query) {
            crow::request req;
            req.add_header("Authorization","Bearer "+valid_token);
            req.url_params=crow::query_string(query);
            return router.drive_routes_for_testing().handle_get_trash(req);
        };
        REQUIRE(page("?after_file=-1").code==400);
        REQUIRE(page("?page_size=501").code==400);
        auto response=page("?page_size=1&preview_folder="+std::to_string(second));
        REQUIRE(response.code==200);
        auto json=crow::json::load(response.body);
        REQUIRE(json["folders"].size()==2);
        REQUIRE(json["folders"][1]["id"].i()==child);
        REQUIRE(json["next_folder"].i()==first);
        REQUIRE(json["next_file"].i()==0);
        auto next=crow::json::load(page("?after_file=0&after_folder="+std::to_string(first)).body);
        REQUIRE(next["folders"].size()==2);
        REQUIRE(next["folders"][0]["id"].i()==second);
        REQUIRE(next["next_folder"].i()==0);
    }

    SECTION("1. Basic Soft Delete (Files & Folders)") {
        int folder_id = create_test_folder(valid_token);
        REQUIRE(folder_id != -1);

        crow::request trash_req;
        trash_req.add_header("Authorization", "Bearer " + valid_token);
        
        crow::response trash_res = router.drive_routes_for_testing().handle_trash_folder(trash_req, folder_id);
        REQUIRE(trash_res.code == 200);

        crow::request list_req;
        list_req.add_header("Authorization", "Bearer " + valid_token);
        crow::response list_res = router.drive_routes_for_testing().handle_get_tree(list_req);
        REQUIRE(list_res.code == 200);
        REQUIRE(list_res.body.find(std::to_string(folder_id)) == std::string::npos);
    }

    SECTION("2. State Isolation (Trash Security)") {
        int folder_id = create_test_folder(valid_token);
        
        crow::request trash_req;
        trash_req.add_header("Authorization", "Bearer " + valid_token);
        router.drive_routes_for_testing().handle_trash_folder(trash_req, folder_id);

        crow::request trash_list_req;
        trash_list_req.add_header("Authorization", "Bearer " + valid_token);
        crow::response list_res = router.drive_routes_for_testing().handle_get_trash(trash_list_req);


        REQUIRE(list_res.code == 200);
        REQUIRE(list_res.body.find(std::to_string(folder_id)) != std::string::npos);
    }

    SECTION("3. Restoration (Restore)") {
        int folder_id = create_test_folder(valid_token);
        
        crow::request trash_req;
        trash_req.add_header("Authorization", "Bearer " + valid_token);
        router.drive_routes_for_testing().handle_trash_folder(trash_req, folder_id);

        crow::request restore_req;
        restore_req.add_header("Authorization", "Bearer " + valid_token);
        crow::response restore_res = router.drive_routes_for_testing().handle_restore_folder(restore_req, folder_id);
        REQUIRE(restore_res.code == 200);


        crow::request list_req;
        list_req.add_header("Authorization", "Bearer " + valid_token);
        crow::response list_res = router.drive_routes_for_testing().handle_get_tree(list_req);
        REQUIRE(list_res.body.find(std::to_string(folder_id)) != std::string::npos);
    }

    SECTION("4. Cascaded Soft Delete") {
        int parent_id = create_test_folder(valid_token);
        create_test_folder(valid_token, parent_id);

        crow::request trash_req;
        trash_req.add_header("Authorization", "Bearer " + valid_token);
        crow::response trash_res = router.drive_routes_for_testing().handle_trash_folder(trash_req, parent_id);
        REQUIRE(trash_res.code == 200);


        crow::request trash_list_req;
        trash_list_req.add_header("Authorization", "Bearer " + valid_token);
        crow::response list_res = router.drive_routes_for_testing().handle_get_trash(trash_list_req);
        REQUIRE(list_res.body.find(std::to_string(parent_id)) != std::string::npos);
    }

    SECTION("5. Hard Delete (Empty Trash)") {
        int folder_id = create_test_folder(valid_token);
        
        crow::request trash_req;
        trash_req.add_header("Authorization", "Bearer " + valid_token);
        router.drive_routes_for_testing().handle_trash_folder(trash_req, folder_id);


        crow::request empty_req;
        empty_req.add_header("Authorization", "Bearer " + valid_token);
        crow::response empty_res = router.drive_routes_for_testing().handle_empty_trash(empty_req);
        REQUIRE(empty_res.code == 200);


        crow::request get_trash_req;
        get_trash_req.add_header("Authorization", "Bearer " + valid_token);
        crow::response trash_res = router.drive_routes_for_testing().handle_get_trash(get_trash_req);
        REQUIRE(trash_res.body.find(std::to_string(folder_id)) == std::string::npos);
    }

    SECTION("6. Security and IDOR in Trash") {
        int folder_id = create_test_folder(valid_token);
        

        crow::request bad_trash_req;
        bad_trash_req.add_header("Authorization", "Bearer " + other_token);
        crow::response trash_res = router.drive_routes_for_testing().handle_trash_folder(bad_trash_req, folder_id);
        REQUIRE((trash_res.code == 403 || trash_res.code == 404));


        crow::request trash_req;
        trash_req.add_header("Authorization", "Bearer " + valid_token);
        router.drive_routes_for_testing().handle_trash_folder(trash_req, folder_id);


        crow::request bad_restore_req;
        bad_restore_req.add_header("Authorization", "Bearer " + other_token);
        crow::response restore_res = router.drive_routes_for_testing().handle_restore_folder(bad_restore_req, folder_id);
        REQUIRE((restore_res.code == 403 || restore_res.code == 404));
    }

    SECTION("Separate deletions remain independently visible and restorable") {
        const int parent = create_test_folder(valid_token);
        const int child = create_test_folder(valid_token, parent);
        const int child_content = create_test_folder(valid_token, child);
        const int inherited = create_test_folder(valid_token, parent);
        crow::request request;
        request.add_header("Authorization", "Bearer " + valid_token);
        crow::request upload;
        upload.add_header("Authorization", "Bearer " + valid_token);
        upload.body = R"({"folder_id":)" + std::to_string(parent) +
            R"(,"encrypted_name":"enc","name_hash":"independent-file","encrypted_fdk":"wrapped","size_bytes":100,"total_chunks":1})";
        const auto uploaded = router.drive_routes_for_testing().handle_init_file_upload(upload);
        REQUIRE(uploaded.code == 201);
        const auto file_id = crow::json::load(uploaded.body)["file_id"].i();
        REQUIRE(parent > 0);
        REQUIRE(child > 0);
        REQUIRE(child_content > 0);
        REQUIRE(inherited > 0);

        REQUIRE(router.drive_routes_for_testing().handle_trash_file(request, file_id).code == 200);
        REQUIRE(router.drive_routes_for_testing().handle_trash_folder(request, child).code == 200);
        REQUIRE(router.drive_routes_for_testing().handle_trash_folder(request, parent).code == 200);

        auto trash = [&]() {
            auto response = router.drive_routes_for_testing().handle_get_trash(request);
            REQUIRE(response.code == 200);
            return crow::json::load(response.body);
        };
        auto trash_root = [](const crow::json::rvalue& entries, int id) {
            for (const auto& item : entries) {
                if (item["id"].i() == id) return item["is_trash_root"].b() ? 1 : 0;
            }
            return -1;
        };

        auto listed = trash();
        CHECK(trash_root(listed["folders"], parent) == 1);
        CHECK(trash_root(listed["folders"], child) == 1);
        CHECK(trash_root(listed["folders"], inherited) == 0);
        CHECK(trash_root(listed["folders"], child_content) == 0);
        CHECK(trash_root(listed["files"], file_id) == 1);

        SECTION("Restoring a file requires its original folder to be restored first") {
            const auto blocked = router.drive_routes_for_testing().handle_restore_file(request, file_id);
            REQUIRE(blocked.code == 409);
            CHECK(crow::json::load(blocked.body)["code"].s() == "RESTORE_PARENT_UNAVAILABLE");
            CHECK(trash_root(trash()["files"], file_id) == 1);

            REQUIRE(router.drive_routes_for_testing().handle_restore_folder(request, parent).code == 200);
            REQUIRE(router.drive_routes_for_testing().handle_restore_file(request, file_id).code == 200);
            auto conn = pool.acquire_connection();
            pqxx::read_transaction txn(*conn);
            const auto row = txn.exec(
                "SELECT folder_id FROM files WHERE id = $1 AND deleted_at IS NULL", pqxx::params{file_id});
            REQUIRE(row.size() == 1);
            CHECK(row[0][0].as<int>() == parent);
        }

        SECTION("Restoring the parent restores only its own deletion group") {
            REQUIRE(router.drive_routes_for_testing().handle_restore_folder(request, parent).code == 200);
            const auto after_parent = trash();
            CHECK(trash_root(after_parent["folders"], parent) == -1);
            CHECK(trash_root(after_parent["folders"], inherited) == -1);
            CHECK(trash_root(after_parent["folders"], child) == 1);
            CHECK(trash_root(after_parent["folders"], child_content) == 0);
            CHECK(trash_root(after_parent["files"], file_id) == 1);
            REQUIRE(router.drive_routes_for_testing().handle_restore_folder(request, child).code == 200);
            REQUIRE(router.drive_routes_for_testing().handle_restore_file(request, file_id).code == 200);
            CHECK(trash()["folders"].size() == 0);
            CHECK(trash()["files"].size() == 0);
        }

        SECTION("Restoring the child alone moves that subtree to the drive root") {
            REQUIRE(router.drive_routes_for_testing().handle_restore_folder(request, child).code == 200);
            const auto after_child = trash();
            CHECK(trash_root(after_child["folders"], parent) == 1);
            CHECK(trash_root(after_child["folders"], child) == -1);
            CHECK(trash_root(after_child["folders"], child_content) == -1);
            const auto tree = crow::json::load(router.drive_routes_for_testing().handle_get_tree(request).body);
            bool child_at_root = false;
            for (const auto& folder : tree["folders"]) {
                if (folder["id"].i() == child) child_at_root = folder["parent_id"].t() == crow::json::type::Null;
            }
            CHECK(child_at_root);
        }

        SECTION("Hard deleting a parent preserves separately trashed descendants") {
            const bool batch = GENERATE(false, true);
            if (batch) {
                request.body = "{\"folder_ids\":[" + std::to_string(parent) + "]}";
                REQUIRE(router.drive_routes_for_testing().handle_batch_hard_delete_folders(request).code == 200);
            } else {
                REQUIRE(router.drive_routes_for_testing().handle_hard_delete_folder(request, parent).code == 200);
            }
            const auto after_hard_delete = trash();
            CHECK(trash_root(after_hard_delete["folders"], parent) == -1);
            CHECK(trash_root(after_hard_delete["folders"], inherited) == -1);
            CHECK(trash_root(after_hard_delete["folders"], child) == 1);
            CHECK(trash_root(after_hard_delete["folders"], child_content) == 0);
            CHECK(trash_root(after_hard_delete["files"], file_id) == 1);
            request.body.clear();
            REQUIRE(router.drive_routes_for_testing().handle_restore_folder(request, child).code == 200);
            REQUIRE(router.drive_routes_for_testing().handle_restore_file(request, file_id).code == 200);
        }

        SECTION("Emptying the trash permanently removes both groups") {
            REQUIRE(router.drive_routes_for_testing().handle_empty_trash(request).code == 200);
            CHECK(trash()["folders"].size() == 0);
            CHECK(trash()["files"].size() == 0);
            CHECK(router.drive_routes_for_testing().handle_restore_folder(request, parent).code == 404);
            CHECK(router.drive_routes_for_testing().handle_restore_folder(request, child).code == 404);
            CHECK(router.drive_routes_for_testing().handle_restore_file(request, file_id).code == 404);
        }
    }

    SECTION("7. Edge Case - Restored Item Collision") {
        crow::request req_create_a;
        req_create_a.add_header("Authorization", "Bearer " + valid_token);
        req_create_a.body = R"({"folder_id": null, "encrypted_name": "enc_file_a", "name_hash": "hash_a", "encrypted_fdk": "mock_encrypted_fdk", "size_bytes": 100, "total_chunks": 1})";
        crow::response res_create_a = router.drive_routes_for_testing().handle_init_file_upload(req_create_a);
        REQUIRE(res_create_a.code == 201);
        int file_a_id = crow::json::load(res_create_a.body)["file_id"].i();

        crow::request req_trash_a;
        req_trash_a.add_header("Authorization", "Bearer " + valid_token);
        crow::response res_trash_a = router.drive_routes_for_testing().handle_trash_file(req_trash_a, file_a_id);
        REQUIRE(res_trash_a.code == 200);

        crow::response res_create_a2 = router.drive_routes_for_testing().handle_init_file_upload(req_create_a);
        REQUIRE(res_create_a2.code == 201);
        
        crow::request req_restore_a;
        req_restore_a.add_header("Authorization", "Bearer " + valid_token);
        crow::response res_restore_a = router.drive_routes_for_testing().handle_restore_file(req_restore_a, file_a_id);
        REQUIRE(res_restore_a.code == 409);
        REQUIRE(crow::json::load(res_restore_a.body)["error"].s() == "Item já existe no destino");

        crow::request req_create_folder_a;
        req_create_folder_a.add_header("Authorization", "Bearer " + valid_token);
        req_create_folder_a.body = R"({"parent_id": null, "encrypted_name": "enc_folder_a", "name_hash": "folder_hash_a"})";
        crow::response res_create_folder_a = router.drive_routes_for_testing().handle_create_folder(req_create_folder_a);
        REQUIRE(res_create_folder_a.code == 201);
        int folder_a_id = crow::json::load(res_create_folder_a.body)["id"].i();

        crow::request req_trash_folder_a;
        req_trash_folder_a.add_header("Authorization", "Bearer " + valid_token);
        crow::response res_trash_folder_a = router.drive_routes_for_testing().handle_trash_folder(req_trash_folder_a, folder_a_id);
        REQUIRE(res_trash_folder_a.code == 200);

        crow::response res_create_folder_a2 = router.drive_routes_for_testing().handle_create_folder(req_create_folder_a);
        REQUIRE(res_create_folder_a2.code == 201);

        crow::request req_restore_folder_a;
        req_restore_folder_a.add_header("Authorization", "Bearer " + valid_token);
        crow::response res_restore_folder_a = router.drive_routes_for_testing().handle_restore_folder(req_restore_folder_a, folder_a_id);
        REQUIRE(res_restore_folder_a.code == 409);
        REQUIRE(crow::json::load(res_restore_folder_a.body)["error"].s() == "Item já existe no destino");

        crow::request renamed;
        renamed.add_header("Authorization", "Bearer " + valid_token);
        renamed.body = R"({"encrypted_name":"missing_hash"})";
        REQUIRE(router.drive_routes_for_testing().handle_restore_file(renamed, file_a_id).code == 400);
        renamed.body = R"({"encrypted_name":"enc_restored_file","name_hash":")" + std::string(64, 'a') + R"("})";
        REQUIRE(router.drive_routes_for_testing().handle_restore_file(renamed, file_a_id).code == 400);

        // The same unpadded Base64URL BLAKE2b-256 digests sent by the Drive client.
        const std::string file_hash = "1znbQ3_xshriZHpBP3RMvqWUPlu4iy5AV7E1AwWGzyE"; // restaurado.txt
        const std::string folder_hash = "rwxcKXlCjl6ji1O40RFNag9KoxNZDOpImhiZTUypOGA"; // Pasta restaurada 😀
        renamed.body = R"({"encrypted_name":"enc_restored_file","name_hash":")" + file_hash + R"("})";
        REQUIRE(router.drive_routes_for_testing().handle_restore_file(renamed, file_a_id).code == 200);
        renamed.body = R"({"encrypted_name":"enc_restored_folder","name_hash":")" + folder_hash + R"("})";
        REQUIRE(router.drive_routes_for_testing().handle_restore_folder(renamed, folder_a_id).code == 200);
        const auto contents = crow::json::load(router.drive_routes_for_testing().handle_get_trash(renamed).body);
        CHECK(contents["files"].size() == 0);
        CHECK(contents["folders"].size() == 0);
        auto connection = pool.acquire_connection();
        pqxx::work verify(*connection);
        CHECK(verify.exec("SELECT encrypted_name FROM files WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id",
            pqxx::params{fake_user_id}).size() == 2);
        const auto recovered_file = verify.exec("SELECT encrypted_name, name_hash FROM files WHERE id = $1",
            pqxx::params{file_a_id});
        CHECK(recovered_file[0][0].as<std::string>() == "enc_restored_file");
        CHECK(recovered_file[0][1].as<std::string>() == file_hash);
        CHECK(verify.exec("SELECT encrypted_name FROM folders WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id",
            pqxx::params{fake_user_id}).size() == 2);
        const auto recovered_folder = verify.exec("SELECT encrypted_name, name_hash FROM folders WHERE id = $1",
            pqxx::params{folder_a_id});
        CHECK(recovered_folder[0][0].as<std::string>() == "enc_restored_folder");
        CHECK(recovered_folder[0][1].as<std::string>() == folder_hash);
    }

    SECTION("Restoring a folder checks file names in its actual destination") {
        for (const bool root : {true, false}) {
            const std::optional<uint64_t> parent = root ? std::nullopt :
                std::optional<uint64_t>(folder_mgr.create_folder(fake_user_id, {}, "parent", "parent_hash"));
            const auto folder = folder_mgr.create_folder(fake_user_id, parent, "folder", "shared_name_hash");
            crow::request request;
            request.add_header("Authorization", "Bearer " + valid_token);
            REQUIRE(router.drive_routes_for_testing().handle_trash_folder(request, folder).code == 200);
            request.body = std::string(R"({"folder_id":)") + (parent ? std::to_string(*parent) : "null") +
                R"(,"encrypted_name":"file","name_hash":"shared_name_hash","encrypted_fdk":"wrapped","size_bytes":1,"total_chunks":1})";
            REQUIRE(router.drive_routes_for_testing().handle_init_file_upload(request).code == 201);
            request.body.clear();
            CHECK(router.drive_routes_for_testing().handle_restore_folder(request, folder).code == 409);
            request.body = R"({"encrypted_name":"restored_folder","name_hash":"rwxcKXlCjl6ji1O40RFNag9KoxNZDOpImhiZTUypOGA"})";
            CHECK(router.drive_routes_for_testing().handle_restore_folder(request, folder).code == 200);
        }
    }

    SECTION("8. Restoring a deleted folder restores its files in place") {
        int folder_id = create_test_folder(valid_token);
        REQUIRE(folder_id != -1);

        int file_id = 0;
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            auto res = txn.exec(
                "INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) "
                "VALUES ($1, $2, 'enc_file_b', 'hash_b', 'mock_encrypted_fdk', 100, 1, true) RETURNING id",
                pqxx::params{fake_user_id, folder_id}
            );
            file_id = res[0][0].as<int>();
            txn.commit();
        }

        crow::request req_trash_folder;
        req_trash_folder.add_header("Authorization", "Bearer " + valid_token);
        crow::response res_trash_folder = router.drive_routes_for_testing().handle_trash_folder(req_trash_folder, folder_id);
        REQUIRE(res_trash_folder.code == 200);

        crow::request req_restore_file;
        req_restore_file.add_header("Authorization", "Bearer " + valid_token);
        crow::response res_restore_file = router.drive_routes_for_testing().handle_restore_file(req_restore_file, file_id);
        REQUIRE(res_restore_file.code == 409);
        CHECK(crow::json::load(res_restore_file.body)["code"].s() == "RESTORE_PARENT_UNAVAILABLE");
        REQUIRE(router.drive_routes_for_testing().handle_restore_folder(req_restore_file, folder_id).code == 200);

        crow::request req_tree;
        req_tree.add_header("Authorization", "Bearer " + valid_token);
        crow::response res_tree = router.drive_routes_for_testing().handle_get_tree(req_tree);
        REQUIRE(res_tree.code == 200);
        
        auto tree_body = crow::json::load(res_tree.body);
        bool found_in_folder = false;
        for (const auto& file : tree_body["files"]) {
            if (file["id"].i() == file_id && file["folder_id"].i() == folder_id) {
                found_in_folder = true;
                break;
            }
        }
        REQUIRE(found_in_folder);
    }

    SECTION("9. IDOR e JWT Signature Tampering") {
        int folder_id = create_test_folder(valid_token);

        std::string tampered_token = valid_token;
        size_t dot_pos = tampered_token.find('.');
        if (dot_pos != std::string::npos && dot_pos + 5 < tampered_token.length()) {
            tampered_token[dot_pos + 5] = tampered_token[dot_pos + 5] == 'A' ? 'B' : 'A';
        }
        
        crow::request req_tampered;
        req_tampered.add_header("Authorization", "Bearer " + tampered_token);
        crow::response res_tampered = router.drive_routes_for_testing().handle_trash_folder(req_tampered, folder_id);
        REQUIRE(res_tampered.code == 401);

        std::string other_token = auth.generate_token(static_cast<uint64_t>(other_user_id));
        crow::request req_idor;
        req_idor.add_header("Authorization", "Bearer " + other_token);
        crow::response res_idor = router.drive_routes_for_testing().handle_trash_folder(req_idor, folder_id);
        REQUIRE(res_idor.code == 404); 

        crow::request req_legit;
        req_legit.add_header("Authorization", "Bearer " + valid_token);
        crow::response res_legit = router.drive_routes_for_testing().handle_trash_folder(req_legit, folder_id);
        REQUIRE(res_legit.code == 200);

        crow::request req_idor_restore;
        req_idor_restore.add_header("Authorization", "Bearer " + other_token);
        crow::response res_idor_restore = router.drive_routes_for_testing().handle_restore_folder(req_idor_restore, folder_id);
        REQUIRE(res_idor_restore.code == 404);
    }

    SECTION("10. Batch Hard Delete") {
        int file1_id = 0, file2_id = 0, file3_id = 0;
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            auto res1 = txn.exec(
                "INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete, deleted_at) "
                "VALUES ($1, NULL, 'enc_file_b1', 'hash_b1', 'mock_encrypted_fdk', 100, 1, true, NOW()) RETURNING id",
                pqxx::params{fake_user_id}
            );
            file1_id = res1[0][0].as<int>();

            auto res2 = txn.exec(
                "INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete, deleted_at) "
                "VALUES ($1, NULL, 'enc_file_b2', 'hash_b2', 'mock_encrypted_fdk', 200, 1, true, NOW()) RETURNING id",
                pqxx::params{fake_user_id}
            );
            file2_id = res2[0][0].as<int>();
            
            auto res3 = txn.exec(
                "INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete, deleted_at) "
                "VALUES ($1, NULL, 'enc_file_b3', 'hash_b3', 'mock_encrypted_fdk', 300, 1, true, NULL) RETURNING id",
                pqxx::params{fake_user_id}
            );
            file3_id = res3[0][0].as<int>();

            txn.commit();
        }

        // Test normal batch hard delete
        crow::request req;
        req.url = "/trash/files/batch-delete";
        req.method = crow::HTTPMethod::Delete;
        req.add_header("Authorization", "Bearer " + valid_token);
        
        crow::json::wvalue req_body;
        req_body["file_ids"] = std::vector<int>{file1_id, file2_id, file3_id};
        req.body = req_body.dump();
        
        crow::response res = router.drive_routes_for_testing().handle_batch_hard_delete(req);
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body["deleted_count"].i() == 2); // Only file1 and file2 are in trash

        // Verification
        {
            auto conn = pool.acquire_connection();
            pqxx::nontransaction txn(*conn);
            auto count = txn.exec("SELECT COUNT(*) FROM files WHERE id IN (" + std::to_string(file1_id) + "," + std::to_string(file2_id) + ")");
            REQUIRE(count[0][0].as<int>() == 0); // Both hard deleted

            auto count3 = txn.exec("SELECT COUNT(*) FROM files WHERE id = " + std::to_string(file3_id));
            REQUIRE(count3[0][0].as<int>() == 1); // Not deleted because not in trash
        }
        
        // Anti-DoS Limits
        std::vector<int> massive_ids;
        for(int i = 0; i < 101; i++) massive_ids.push_back(i);
        
        crow::json::wvalue req_dos_body;
        req_dos_body["file_ids"] = massive_ids;
        req.body = req_dos_body.dump();
        crow::response res_dos = router.drive_routes_for_testing().handle_batch_hard_delete(req);
        REQUIRE(res_dos.code == 400);
        
        // IDOR Test
        crow::request req_idor;
        req_idor.url = "/trash/files/batch-delete";
        req_idor.method = crow::HTTPMethod::Delete;
        req_idor.add_header("Authorization", "Bearer " + other_token);
        
        crow::json::wvalue req_idor_body;
        req_idor_body["file_ids"] = std::vector<int>{file3_id};
        req_idor.body = req_idor_body.dump();
        
        crow::response res_idor = router.drive_routes_for_testing().handle_batch_hard_delete(req_idor);
        REQUIRE(res_idor.code == 200);
        REQUIRE(crow::json::load(res_idor.body)["deleted_count"].i() == 0); // Should delete 0 since file3 belongs to fake_user_id
    }

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('" + test_username_1 + "', '" + test_username_2 + "')");
        txn.commit();
    }
}
