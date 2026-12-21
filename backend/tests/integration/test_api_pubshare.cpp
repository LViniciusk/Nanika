#include <catch2/catch_test_macros.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FileManager.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/pubshare/PubshareManager.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "test_helpers.hpp"
#include "utils.hpp"
#include "utils/RandomIds.hpp"
#include <crow_all.h>
#include <chrono>
#include <filesystem>
#include <future>
#include <fstream>
#include <string>

namespace {

struct PubshareFixture {
    DatabasePool pool{2, get_secure_conn_string()};
    MockEmailService mock_email;
    AuthService auth{"pubshare_pepper", "pubshare_secret", &mock_email};
    FileManager file_mgr{pool};
    FolderManager folder_mgr{pool};
    FileChunker chunker{"./test_pubshare_private/"};
    PubshareManager pubshare{pool};
    ApiRouter router{pool, auth, folder_mgr, &file_mgr, &chunker, nullptr, {}, false, {}, &pubshare};

    auto& pubshare_routes() { return router.pubshare_routes_for_testing(); }

    int admin_id = 0;
    int user_id = 0;
    uint64_t root_id = 0;
    uint64_t baseline_used = 0;
    uint64_t baseline_capacity = 32212254720ULL;
    int baseline_retention = 0;
    std::string admin_token;

    PubshareFixture() {
        std::filesystem::create_directories("./test_pubshare_private/");
        {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('pubshare_admin', 'pubshare_user')");
        admin_id = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('pubshare_admin', 'pubshare_admin@test.com', 'hash', true) RETURNING id"
        )[0][0].as<int>();
        user_id = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('pubshare_user', 'pubshare_user@test.com', 'hash', true) RETURNING id"
        )[0][0].as<int>();
        const auto settings = txn.exec("SELECT capacity_bytes, retention_days FROM pubshare_settings WHERE id = 1");
        if (!settings.empty()) {
            baseline_capacity = settings[0][0].as<uint64_t>();
            baseline_retention = settings[0][1].as<int>();
        }
        txn.commit();
        }
        baseline_used = pubshare.get_config().used_bytes;
        root_id = pubshare.create_folder(
            "test_pubshare_" + Base62Generator::generate(10), std::nullopt).id;
        admin_token = auth.generate_token(static_cast<uint64_t>(admin_id));
    }

    ~PubshareFixture() {
        try {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM users WHERE username IN ('pubshare_admin', 'pubshare_user')");
            txn.exec("UPDATE pubshare_settings SET capacity_bytes = $1, retention_days = $2 WHERE id = 1",
                     pqxx::params{baseline_capacity, baseline_retention});
            txn.commit();
            if (root_id > 0) {
                try { pubshare.remove_item(root_id); } catch (...) {}
            }
        } catch (...) {
        }
        std::filesystem::remove_all("./test_pubshare_data/");
        std::filesystem::remove_all("./test_pubshare_private/");
    }

    crow::request json_request(const std::string& method, const std::string& body,
                               const std::string& token = "") {
        crow::request req;
        req.method = method == "POST" ? crow::HTTPMethod::Post
                   : method == "PATCH" ? crow::HTTPMethod::Patch
                   : method == "PUT" ? crow::HTTPMethod::Put
                   : crow::HTTPMethod::Get;
        req.body = body;
        if (!token.empty()) req.add_header("Authorization", "Bearer " + token);
        return req;
    }

    crow::json::rvalue create_folder(const std::string& name, int parent_id = 0) {
        auto req = json_request("POST", R"({"name":")" + name + R"(","parent_id":)" +
            (parent_id > 0 ? std::to_string(parent_id) : std::to_string(root_id)) + "}");
        const auto response = pubshare_routes().handle_pubshare_create_folder(req);
        REQUIRE(response.code == 201);
        return crow::json::load(response.body);
    }

    crow::json::rvalue init_upload(const std::string& name, const std::string& mime,
                                   int size, int parent_id = 0) {
        auto req = json_request("POST", R"({"name":")" + name + R"(","mime_type":")" + mime +
            R"(","size_bytes":)" + std::to_string(size) + R"(,"parent_id":)" +
            (parent_id > 0 ? std::to_string(parent_id) : std::to_string(root_id)) + "}");
        const auto response = pubshare_routes().handle_pubshare_init_upload(req);
        REQUIRE(response.code == 201);
        return crow::json::load(response.body);
    }

    void upload_chunk(int item_id, int index, const std::string& body, const std::string& token) {
        crow::request req;
        req.method = crow::HTTPMethod::Put;
        req.body = body;
        req.add_header("X-Pubshare-Upload-Token", token);
        const auto response = pubshare_routes().handle_pubshare_upload_chunk(req, item_id, index);
        REQUIRE(response.code == 200);
    }

    crow::response complete(int item_id, const std::string& token) {
        crow::request req;
        req.method = crow::HTTPMethod::Post;
        req.add_header("X-Pubshare-Upload-Token", token);
        return pubshare_routes().handle_pubshare_complete_upload(req, item_id);
    }

    crow::json::rvalue list(int parent_id = 0) {
        crow::request req;
        req.url = "/pubshare/items";
        req.url += "?parent_id=" + std::to_string(parent_id > 0 ? parent_id : root_id);
        const auto response = pubshare_routes().handle_pubshare_items(req);
        REQUIRE(response.code == 200);
        return crow::json::load(response.body);
    }
};


}  // namespace

TEST_CASE("Pubshare - configuração, pastas e navegação", "[api][pubshare]") {
    set_test_environment("PUBSHARE_ROOT", "./test_pubshare_data");
    set_test_environment("PUBSHARE_MASTER_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    set_test_environment("PUBSHARE_MAX_FILE_BYTES", "2147483648");
    set_test_environment("PUBSHARE_ADMIN_USERNAMES", "pubshare_admin");
    PubshareFixture fx;

    SECTION("configuração inicial expõe 30 GB e retenção desligada") {
        crow::request req;
        auto response = fx.pubshare_routes().handle_pubshare_config(req);
        REQUIRE(response.code == 200);
        const auto body = crow::json::load(response.body);
        REQUIRE(body);
        REQUIRE(body["enabled"].b());
        REQUIRE(body["capacity_bytes"].u() == 30ULL * 1024 * 1024 * 1024);
        REQUIRE(body["used_bytes"].u() == fx.baseline_used);
        REQUIRE(body["retention_days"].i() == 0);
        REQUIRE(body["chunk_size"].u() == 4ULL * 1024 * 1024);
        REQUIRE(!body["is_admin"].b());
    }

    SECTION("cria pastas, lista, renomeia e detecta conflito de nome") {
        const auto root = fx.create_folder("Grupo");
        const int root_id = root["id"].i();
        REQUIRE(root["is_folder"].b());
        REQUIRE(root["name"].s() == "Grupo");
        REQUIRE(root["updated_at"].s().size() > 1);
        REQUIRE(std::string(root["updated_at"].s()).back() == 'Z');

        const auto child = fx.create_folder("Fotos", root_id);
        REQUIRE(child["parent_id"].i() == root_id);

        crow::request folders_req;
        auto folders_res = fx.pubshare_routes().handle_pubshare_folders(folders_req);
        REQUIRE(folders_res.code == 200);
        const auto folders = crow::json::load(folders_res.body);
        REQUIRE(folders["folders"].size() >= 2);

        crow::request public_req;
        const auto public_res = fx.pubshare_routes().handle_pubshare_public_item(
            public_req, root["public_id"].s());
        REQUIRE(public_res.code == 200);
        REQUIRE(crow::json::load(public_res.body)["name"].s() == "Grupo");

        auto list_root = fx.list();
        REQUIRE(list_root["items"].size() == 1);
        REQUIRE(list_root["items"][0]["name"].s() == "Grupo");

        auto list_child = fx.list(root_id);
        REQUIRE(list_child["items"].size() == 1);
        REQUIRE(list_child["breadcrumbs"].size() >= 1);
        REQUIRE(list_child["breadcrumbs"][list_child["breadcrumbs"].size() - 1]["id"].i() == root_id);

        auto conflict = fx.json_request("POST", R"({"name":"fotos","parent_id":)" + std::to_string(root_id) + "}");
        auto conflict_res = fx.pubshare_routes().handle_pubshare_create_folder(conflict);
        REQUIRE(conflict_res.code == 409);
        REQUIRE(crow::json::load(conflict_res.body)["code"].s() == "NAME_CONFLICT");

        auto rename = fx.json_request("PATCH", R"({"name":"Galeria"})");
        auto rename_res = fx.pubshare_routes().handle_pubshare_update_item(rename, child["id"].i());
        REQUIRE(rename_res.code == 200);
        REQUIRE(crow::json::load(rename_res.body)["name"].s() == "Galeria");

        auto icon_update = fx.json_request("PATCH", R"({"name":"Galeria Pro","icon":"folder-code:teal"})");
        auto icon_res = fx.pubshare_routes().handle_pubshare_update_item(icon_update, child["id"].i());
        REQUIRE(icon_res.code == 200);
        const auto icon_body = crow::json::load(icon_res.body);
        REQUIRE(icon_body["name"].s() == "Galeria Pro");
        REQUIRE(icon_body["icon"].s() == "folder-code:teal");

        auto icon_clear = fx.json_request("PATCH", R"({"icon":null})");
        auto clear_res = fx.pubshare_routes().handle_pubshare_update_item(icon_clear, child["id"].i());
        REQUIRE(clear_res.code == 200);
        REQUIRE_FALSE(crow::json::load(clear_res.body).has("icon"));

        auto other = fx.create_folder("Outra");
        auto move = fx.json_request("PATCH", R"({"parent_id":)" + std::to_string(other["id"].i()) + "}");
        REQUIRE(fx.pubshare_routes().handle_pubshare_update_item(move, child["id"].i()).code == 200);

        auto cycle = fx.json_request("PATCH", R"({"parent_id":)" + std::to_string(child["id"].i()) + "}");
        REQUIRE(fx.pubshare_routes().handle_pubshare_update_item(cycle, other["id"].i()).code == 400);

        auto delete_res = fx.pubshare_routes().handle_pubshare_delete_item(fx.json_request("DELETE", ""), root_id);
        REQUIRE(delete_res.code == 200);
        REQUIRE(fx.list()["items"].size() == 1);
    }

    SECTION("active folder is paged by name with ancestry and a deletion-safe boundary") {
        const auto target = fx.pubshare.create_folder("target", fx.root_id);
        const auto first = fx.pubshare.create_folder("01 + #&%", target.id);
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec(
                "INSERT INTO pubshare_items(public_id,parent_id,is_folder,name) "
                "SELECT 'qa-'||$1::bigint||'-'||i, $1, TRUE, 'n'||lpad(i::text,5,'0')"
                " FROM generate_series(1001,1,-1) i", pqxx::params{target.id});
            txn.commit();
        }
        const auto query = "?parent_id=" + std::to_string(target.id) + "&order=name";
        crow::request req;
        const auto page = [&](const std::string& rest) {
            req.url_params = crow::query_string(query + rest);
            auto response = fx.pubshare_routes().handle_pubshare_items(req);
            REQUIRE(response.code == 200);
            return crow::json::load(response.body);
        };
        auto start = page("&limit=1");
        REQUIRE(start["items"][0]["id"].u() == first.id);
        REQUIRE(start["breadcrumbs"].size() == 2);
        REQUIRE(start["breadcrumbs"][0]["id"].u() == fx.root_id);
        REQUIRE(start["breadcrumbs"][1]["public_id"].s() == target.public_id);
        REQUIRE(start["has_more"].b());
        fx.pubshare.remove_item(first.id);
        auto next = page("&after_name=01%20%2B%20%23%26%25&limit=1000");
        REQUIRE(next["breadcrumbs"].size() == 0);
        REQUIRE(next["items"].size() == 1000);
        REQUIRE(next["items"][0]["name"].s() == "n00001");
        REQUIRE(next["items"][999]["name"].s() == "n01000");
        REQUIRE(next["has_more"].b());
        auto final = page("&after_name=n01000&limit=1000");
        REQUIRE_FALSE(final["has_more"].b());
        REQUIRE(final["has_other_folders"].b());
        REQUIRE(final["items"].size() == 1);
        REQUIRE(final["items"][0]["name"].s() == "n01001");

        for (const auto invalid : {"&limit=0","&limit=1001","&after_folder=8"}) {
            req.url_params = crow::query_string(query + invalid);
            REQUIRE(fx.pubshare_routes().handle_pubshare_items(req).code == 400);
        }
        req.url_params = crow::query_string("?exclude_parent_id=" + std::to_string(target.id));
        auto remaining = crow::json::load(fx.pubshare_routes().handle_pubshare_tree(req).body);
        REQUIRE(remaining);
        for (const auto& row : remaining["items"]) {
            if (row["parent_id"].t() != crow::json::type::Null)
                REQUIRE(row["parent_id"].u() != target.id);
        }
        req.url_params = crow::query_string("?exclude_parent_id=-1");
        REQUIRE(fx.pubshare_routes().handle_pubshare_tree(req).code == 400);
    }

    SECTION("tree paginates by strictly increasing IDs and bounds the page size") {
        fx.create_folder("pagina-a");
        fx.create_folder("pagina-b");
        crow::request req;
        for (const auto query : {"?limit=0", "?limit=501", "?after_id=-1", "?after_id=bad"}) {
            req.url_params = crow::query_string(query);
            REQUIRE(fx.pubshare_routes().handle_pubshare_tree(req).code == 400);
        }
        req.url_params = crow::query_string("?limit=1");
        const auto first = crow::json::load(fx.pubshare_routes().handle_pubshare_tree(req).body);
        REQUIRE(first["items"].size() == 1);
        REQUIRE(first["has_more"].b());
        const auto cursor = first["items"][0]["id"].i();
        req.url_params = crow::query_string("?limit=1&after_id=" + std::to_string(cursor));
        const auto second = crow::json::load(fx.pubshare_routes().handle_pubshare_tree(req).body);
        REQUIRE(second["items"].size() == 1);
        REQUIRE(second["items"][0]["id"].i() > cursor);
    }

    SECTION("tree devolve todos os metadados prontos e ignora uploads em andamento") {
        const auto tree_folder = fx.create_folder("Arvore");
        const int tree_folder_id = tree_folder["id"].i();
        const auto subtree = fx.create_folder("Sub", tree_folder_id);
        const std::string content = "folha";
        const auto ready = fx.init_upload("folha.txt", "text/plain", content.size(), subtree["id"].i());
        fx.upload_chunk(ready["id"].i(), 0, content, ready["upload_token"].s());
        REQUIRE(fx.complete(ready["id"].i(), ready["upload_token"].s()).code == 200);
        fx.init_upload("pendente.bin", "application/octet-stream", 100, tree_folder_id);

        crow::request req;
        const auto response = fx.pubshare_routes().handle_pubshare_tree(req);
        REQUIRE(response.code == 200);
        const auto body = crow::json::load(response.body);
        REQUIRE(body);
        REQUIRE(body["items"].size() >= 4);
        bool found_folder = false;
        bool found_subtree = false;
        bool found_file = false;
        bool found_pending = false;
        for (const auto& item : body["items"]) {
            const std::string name = item["name"].s();
            if (name == "Arvore") {
                found_folder = true;
                REQUIRE(item["is_folder"].b());
                REQUIRE(item["public_id"].s() == tree_folder["public_id"].s());
            }
            if (name == "Sub") {
                found_subtree = true;
                REQUIRE(item["parent_id"].i() == tree_folder_id);
            }
            if (name == "folha.txt") {
                found_file = true;
                REQUIRE(item["parent_id"].i() == subtree["id"].i());
                REQUIRE(item["size_bytes"].u() == content.size());
                REQUIRE(item["status"].s() == "ready");
            }
            if (name == "pendente.bin") found_pending = true;
        }
        REQUIRE(found_folder);
        REQUIRE(found_subtree);
        REQUIRE(found_file);
        REQUIRE(!found_pending);
    }

    SECTION("rejeita nomes inseguros e pais inválidos") {
        const std::vector<std::string> unsafe_names = {"", "   ", ".", "..", "nome.  ", "../x", "a/b", "a\\b", std::string("a\nb")};
        for (const std::string& name : unsafe_names) {
            auto req = fx.json_request("POST", R"({"name":")" + name + R"("})");
            REQUIRE(fx.pubshare_routes().handle_pubshare_create_folder(req).code == 400);
        }
        auto req = fx.json_request("POST", R"({"name":"x","parent_id":999999})");
        REQUIRE(fx.pubshare_routes().handle_pubshare_create_folder(req).code == 404);
    }

    SECTION("admin altera retenção e usuário comum recebe 403") {
        auto no_token = fx.json_request("PUT", R"({"retention_days":7})");
        REQUIRE(fx.pubshare_routes().handle_pubshare_settings(no_token).code == 401);

        const std::string user_token = fx.auth.generate_token(static_cast<uint64_t>(fx.user_id));
        auto user_req = fx.json_request("PUT", R"({"retention_days":7})", user_token);
        REQUIRE(fx.pubshare_routes().handle_pubshare_settings(user_req).code == 403);

        auto admin_req = fx.json_request("PUT", R"({"retention_days":30})", fx.admin_token);
        auto response = fx.pubshare_routes().handle_pubshare_settings(admin_req);
        REQUIRE(response.code == 200);
        REQUIRE(crow::json::load(response.body)["retention_days"].i() == 30);
        REQUIRE(fx.pubshare.get_config().retention_days == 30);

        auto invalid = fx.json_request("PUT", R"({"retention_days":-1})", fx.admin_token);
        REQUIRE(fx.pubshare_routes().handle_pubshare_settings(invalid).code == 400);
        auto fractional = fx.json_request("PUT", R"({"retention_days":7.5})", fx.admin_token);
        REQUIRE(fx.pubshare_routes().handle_pubshare_settings(fractional).code == 400);
    }
}

TEST_CASE("Pubshare - upload, download e quota", "[api][pubshare]") {
    set_test_environment("PUBSHARE_ROOT", "./test_pubshare_data");
    set_test_environment("PUBSHARE_MASTER_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    set_test_environment("PUBSHARE_MAX_FILE_BYTES", "2147483648");
    PubshareFixture fx;

    SECTION("chunks preparados ficam invisíveis até a publicação e descartá-los preserva o arquivo") {
        PubshareStorage storage("./test_pubshare_data",
                               "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        const auto wrapped_key = storage.generate_wrapped_key();
        constexpr uint64_t id = 987654;
        {
            auto staged = storage.stage_chunk(id, 0, "original", wrapped_key);
            REQUIRE_FALSE(storage.has_chunk(id, 0));
            staged.publish();
        }
        {
            const auto discarded = storage.stage_chunk(id, 0, "alterado", wrapped_key);
            REQUIRE(storage.read_portion(id, 0, 8, wrapped_key) == "original");
        }
        REQUIRE(storage.read_portion(id, 0, 8, wrapped_key) == "original");
        for (const auto& entry : std::filesystem::directory_iterator("./test_pubshare_data")) {
            REQUIRE(entry.path().extension() != ".tmp");
        }
    }

    SECTION("upload em chunks, listagem, preview e download com Range") {
        const auto folder = fx.create_folder("Grupo");
        const int folder_id = folder["id"].i();
        const std::string content = "Conteudo pubshare";
        const auto init = fx.init_upload("ola.txt", "text/plain", content.size(), folder_id);
        const int item_id = init["id"].i();
        const std::string token = init["upload_token"].s();
        REQUIRE(init["total_chunks"].i() == 1);

        crow::request wrong_token;
        wrong_token.method = crow::HTTPMethod::Put;
        wrong_token.body = content;
        wrong_token.add_header("X-Pubshare-Upload-Token", "errado");
        REQUIRE(fx.pubshare_routes().handle_pubshare_upload_chunk(wrong_token, item_id, 0).code == 403);

        fx.upload_chunk(item_id, 0, content, token);
        const auto completed = fx.complete(item_id, token);
        REQUIRE(completed.code == 200);
        REQUIRE(crow::json::load(completed.body)["status"].s() == "ready");

        const std::string encrypted_path =
            "./test_pubshare_data/" + std::to_string(item_id) + "/0.enc";
        std::ifstream encrypted_file(encrypted_path, std::ios::binary);
        REQUIRE(encrypted_file.is_open());
        const std::string stored((std::istreambuf_iterator<char>(encrypted_file)),
                                 std::istreambuf_iterator<char>());
        REQUIRE(stored.find(content) == std::string::npos);
        REQUIRE(stored.size() > content.size());

        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            const auto row = txn.exec(
                "SELECT encryption_key_wrapped FROM pubshare_items WHERE id = $1",
                pqxx::params{static_cast<int>(item_id)});
            REQUIRE(!row[0][0].is_null());
            REQUIRE(!row[0][0].as<std::string>().empty());
            txn.commit();
        }
        REQUIRE(fx.complete(item_id, token).code == 409);

        crow::request cancellation;
        cancellation.add_header("X-Pubshare-Upload-Token", token);
        REQUIRE(fx.pubshare_routes().handle_pubshare_cancel_upload(cancellation, item_id).code == 409);

        const auto list = fx.list(folder_id);
        REQUIRE(list["items"].size() == 1);
        REQUIRE(list["items"][0]["name"].s() == "ola.txt");

        crow::request download;
        download.url = "/pubshare/items/" + std::to_string(item_id) + "/content";
        auto full = fx.pubshare_routes().handle_pubshare_content(download, item_id);
        REQUIRE(full.code == 200);
        REQUIRE(full.body == content);
        REQUIRE(full.get_header_value("Content-Type") == "application/octet-stream");
        REQUIRE(full.get_header_value("Content-Disposition").find("attachment") == 0);

        crow::request range;
        range.url = download.url;
        range.add_header("Range", "bytes=0-3");
        auto partial = fx.pubshare_routes().handle_pubshare_content(range, item_id);
        REQUIRE(partial.code == 206);
        REQUIRE(partial.body == "Cont");
        REQUIRE(partial.get_header_value("Content-Range") == "bytes 0-3/" + std::to_string(content.size()));

        crow::request open_range;
        open_range.url = download.url;
        open_range.add_header("Range", "bytes=5-");
        auto open_res = fx.pubshare_routes().handle_pubshare_content(open_range, item_id);
        REQUIRE(open_res.code == 206);
        REQUIRE(open_res.body == content.substr(5));
        REQUIRE(open_res.get_header_value("Content-Range").find("bytes 5-") == 0);

        const auto config = fx.pubshare.get_config();
        REQUIRE(config.used_bytes == fx.baseline_used + content.size());
    }

    SECTION("Range atravessa o limite entre chunks criptografados") {
        const auto chunk_size = PubshareStorage::CHUNK_SIZE;
        const std::string first(chunk_size, 'a');
        const std::string last = "bcdef";
        const auto init = fx.init_upload("chunks.bin", "application/octet-stream", first.size() + last.size());
        const auto item_id = init["id"].i();
        const std::string token = init["upload_token"].s();
        fx.upload_chunk(item_id, 0, first, token);
        fx.upload_chunk(item_id, 1, last, token);
        REQUIRE(fx.complete(item_id, token).code == 200);

        crow::request range;
        range.add_header("Range", "bytes=" + std::to_string(chunk_size - 2) + "-" +
                                   std::to_string(chunk_size + 2));
        const auto response = fx.pubshare_routes().handle_pubshare_content(range, item_id);
        REQUIRE(response.code == 206);
        REQUIRE(response.body == "aabcd");
    }

    SECTION("imagens seguras são servidas inline e tipos perigosos como anexo") {
        const std::string image = "PNG!";
        const auto init = fx.init_upload("foto.png", "image/png", image.size());
        fx.upload_chunk(init["id"].i(), 0, image, init["upload_token"].s());
        REQUIRE(fx.complete(init["id"].i(), init["upload_token"].s()).code == 200);

        crow::request req;
        auto inline_res = fx.pubshare_routes().handle_pubshare_content(req, init["id"].i());
        REQUIRE(inline_res.code == 200);
        REQUIRE(inline_res.get_header_value("Content-Type") == "image/png");
        REQUIRE(inline_res.get_header_value("Content-Disposition").find("inline") == 0);

        const std::string html = "<html>";
        const auto html_init = fx.init_upload("x.html", "text/html", html.size());
        fx.upload_chunk(html_init["id"].i(), 0, html, html_init["upload_token"].s());
        REQUIRE(fx.complete(html_init["id"].i(), html_init["upload_token"].s()).code == 200);
        auto html_res = fx.pubshare_routes().handle_pubshare_content(req, html_init["id"].i());
        REQUIRE(html_res.get_header_value("Content-Type") == "application/octet-stream");
        REQUIRE(html_res.get_header_value("Content-Disposition").find("attachment") == 0);
    }

    SECTION("thumbnail do upload é cifrada e servida pelo endpoint público") {
        const std::string content = "conteudo do arquivo";
        const auto init = fx.init_upload("com-thumb.webp", "image/webp", content.size());
        const int item_id = init["id"].i();
        const std::string token = init["upload_token"].s();
        fx.upload_chunk(item_id, 0, content, token);

        crow::request invalid;
        invalid.method = crow::HTTPMethod::Put;
        invalid.body = "thumb";
        invalid.add_header("X-Pubshare-Upload-Token", "errado");
        invalid.add_header("Content-Type", "image/webp");
        REQUIRE(fx.pubshare_routes().handle_pubshare_upload_thumbnail(invalid, item_id).code == 403);

        const std::string thumbnail = "thumb-image-bytes";
        crow::request upload;
        upload.method = crow::HTTPMethod::Put;
        upload.body = thumbnail;
        upload.add_header("X-Pubshare-Upload-Token", token);
        upload.add_header("Content-Type", "image/webp");
        const auto thumbnail_response = fx.pubshare_routes().handle_pubshare_upload_thumbnail(upload, item_id);
        REQUIRE(thumbnail_response.code == 200);
        REQUIRE(crow::json::load(thumbnail_response.body)["updated"].b());

        const auto completed = fx.complete(item_id, token);
        REQUIRE(completed.code == 200);
        REQUIRE(crow::json::load(completed.body)["has_thumbnail"].b());

        crow::request get_thumb;
        auto served = fx.pubshare_routes().handle_pubshare_item_thumbnail(get_thumb, item_id);
        REQUIRE(served.code == 200);
        REQUIRE(served.body == thumbnail);
        REQUIRE(served.get_header_value("Content-Type") == "image/webp");
        REQUIRE(served.get_header_value("Cache-Control").find("max-age") != std::string::npos);

        const std::string thumb_path =
            "./test_pubshare_data/" + std::to_string(item_id) + "/thumb.enc";
        REQUIRE(std::filesystem::exists(thumb_path));
        std::ifstream thumb_file(thumb_path, std::ios::binary);
        const std::string stored((std::istreambuf_iterator<char>(thumb_file)),
                                 std::istreambuf_iterator<char>());
        REQUIRE(stored.find(thumbnail) == std::string::npos);
        REQUIRE(stored.size() > thumbnail.size());

        const auto plain_init = fx.init_upload("sem-thumb.txt", "text/plain", 4);
        fx.upload_chunk(plain_init["id"].i(), 0, "abcd", plain_init["upload_token"].s());
        REQUIRE(fx.complete(plain_init["id"].i(), plain_init["upload_token"].s()).code == 200);
        const auto no_thumb = fx.pubshare_routes().handle_pubshare_item_thumbnail(get_thumb, plain_init["id"].i());
        REQUIRE(no_thumb.code == 404);

        crow::request tree_req;
        const auto tree_response = fx.pubshare_routes().handle_pubshare_tree(tree_req);
        REQUIRE(tree_response.code == 200);
        const auto tree_body = crow::json::load(tree_response.body);
        bool thumb_flag = false;
        bool plain_flag = false;
        for (const auto& item : tree_body["items"]) {
            if (item["id"].i() == item_id) thumb_flag = item["has_thumbnail"].b();
            if (item["id"].i() == plain_init["id"].i()) plain_flag = item["has_thumbnail"].b();
        }
        REQUIRE(thumb_flag);
        REQUIRE(!plain_flag);
    }

    SECTION("thumbnail valida tipo, limite, estado e é removida com o item") {
        const std::string content = "conteudo";
        const auto init = fx.init_upload("valida-thumb.webp", "image/webp", content.size());
        const int item_id = init["id"].i();
        const std::string token = init["upload_token"].s();
        fx.upload_chunk(item_id, 0, content, token);

        crow::request invalid_type;
        invalid_type.method = crow::HTTPMethod::Put;
        invalid_type.body = "thumb";
        invalid_type.add_header("X-Pubshare-Upload-Token", token);
        invalid_type.add_header("Content-Type", "text/plain");
        REQUIRE(fx.pubshare_routes().handle_pubshare_upload_thumbnail(invalid_type, item_id).code == 400);

        crow::request too_large;
        too_large.method = crow::HTTPMethod::Put;
        too_large.body = std::string(1024 * 1024 + 1, 'x');
        too_large.add_header("X-Pubshare-Upload-Token", token);
        too_large.add_header("Content-Type", "image/webp");
        const auto too_large_response = fx.pubshare_routes().handle_pubshare_upload_thumbnail(too_large, item_id);
        REQUIRE(too_large_response.code == 413);
        REQUIRE(crow::json::load(too_large_response.body)["code"].s() == "THUMBNAIL_TOO_LARGE");

        crow::request valid;
        valid.method = crow::HTTPMethod::Put;
        valid.body = "thumb";
        valid.add_header("X-Pubshare-Upload-Token", token);
        valid.add_header("Content-Type", "image/webp; charset=binary");
        REQUIRE(fx.pubshare_routes().handle_pubshare_upload_thumbnail(valid, item_id).code == 200);
        REQUIRE(fx.complete(item_id, token).code == 200);

        crow::request after_complete = valid;
        REQUIRE(fx.pubshare_routes().handle_pubshare_upload_thumbnail(after_complete, item_id).code == 409);

        const std::string thumb_path =
            "./test_pubshare_data/" + std::to_string(item_id) + "/thumb.enc";
        REQUIRE(std::filesystem::exists(thumb_path));
        REQUIRE(fx.pubshare_routes().handle_pubshare_delete_item(
            fx.json_request("DELETE", ""), item_id).code == 200);
        REQUIRE(!std::filesystem::exists(thumb_path));
        REQUIRE(!std::filesystem::exists(
            "./test_pubshare_data/" + std::to_string(item_id)));

        crow::request get_thumb;
        REQUIRE(fx.pubshare_routes().handle_pubshare_item_thumbnail(get_thumb, item_id).code == 404);
    }

    SECTION("upload aceita chunks fora de ordem e exige todos os chunks e o token correto") {
        const auto init = fx.init_upload("grande.bin", "application/octet-stream", 5 * 1024 * 1024);
        const int item_id = init["id"].i();
        const std::string token = init["upload_token"].s();
        REQUIRE(init["total_chunks"].i() == 2);
        REQUIRE(fx.complete(item_id, token).code == 409);

        crow::request out_of_order;
        out_of_order.method = crow::HTTPMethod::Put;
        out_of_order.body = std::string(1024 * 1024, 'b');
        out_of_order.add_header("X-Pubshare-Upload-Token", token);
        REQUIRE(fx.pubshare_routes().handle_pubshare_upload_chunk(out_of_order, item_id, 1).code == 200);
        REQUIRE(fx.pubshare_routes().handle_pubshare_upload_chunk(out_of_order, item_id, 1).code == 200);
        REQUIRE(fx.complete(item_id, token).code == 409);

        crow::request first_chunk;
        first_chunk.method = crow::HTTPMethod::Put;
        first_chunk.body = std::string(4 * 1024 * 1024, 'a');
        first_chunk.add_header("X-Pubshare-Upload-Token", token);
        REQUIRE(fx.pubshare_routes().handle_pubshare_upload_chunk(first_chunk, item_id, 0).code == 200);
        REQUIRE(fx.complete(item_id, "errado").code == 403);
        REQUIRE(fx.complete(item_id, token).code == 200);

        crow::request download;
        const auto boundary = first_chunk.body.size();
        download.add_header("Range", "bytes=" + std::to_string(boundary - 2) + "-" +
                                        std::to_string(boundary + 1));
        const auto response = fx.pubshare_routes().handle_pubshare_content(download, item_id);
        REQUIRE(response.code == 206);
        REQUIRE(response.body == "aabb");
    }

    SECTION("inatividade ignora upload recente mesmo criado há horas e pula um item bloqueado") {
        auto& manager = fx.pubshare;
        auto active = manager.init_upload("ativo", "text/plain", 4, fx.root_id);
        auto locked = manager.init_upload("em curso", "text/plain", 4, fx.root_id);
        auto abandoned = manager.init_upload("abandonado", "text/plain", 4, fx.root_id);
        manager.write_chunk(active.item.id, 0, "abcd", active.upload_token);
        manager.write_chunk(locked.item.id, 0, "abcd", locked.upload_token);
        manager.write_chunk(abandoned.item.id, 0, "abcd", abandoned.upload_token);
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE pubshare_items SET created_at = now()-interval '3 hours', "
                     "updated_at = now()-CASE WHEN id=$1 THEN interval '5 seconds' "
                     "ELSE interval '121 minutes' END WHERE parent_id=$2",
                     pqxx::params{active.item.id, fx.root_id});
            txn.commit();
        }
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("SELECT id FROM pubshare_items WHERE id=$1 FOR UPDATE", pqxx::params{locked.item.id});
            manager.run_cleanup();
            txn.exec("UPDATE pubshare_items SET updated_at=now() WHERE id=$1", pqxx::params{locked.item.id});
            txn.commit();
        }
        REQUIRE_FALSE(manager.get_item(abandoned.item.id));
        REQUIRE_FALSE(std::filesystem::exists("./test_pubshare_data/" + std::to_string(abandoned.item.id)));
        REQUIRE(manager.complete_upload(active.item.id, active.upload_token).status == "ready");
        REQUIRE(manager.complete_upload(locked.item.id, locked.upload_token).status == "ready");
        manager.run_cleanup();
        REQUIRE(manager.read_portion(active.item.id, 0, 4) == "abcd");
        REQUIRE(manager.read_portion(locked.item.id, 0, 4) == "abcd");
    }

    SECTION("nome reservado por upload também conflita com pasta e edição composta é atômica") {
        const auto held = fx.pubshare.init_upload("abc", "text/plain", 4, fx.root_id);
        const auto conflict = fx.json_request("POST", R"({"name":"ABC","parent_id":)" +
                                                        std::to_string(fx.root_id) + "}");
        REQUIRE(fx.pubshare_routes().handle_pubshare_create_folder(conflict).code == 409);
        const auto parent = fx.pubshare.create_folder("outra", fx.root_id);
        const auto child = fx.pubshare.create_folder("origem", parent.id);
        const auto patch = fx.json_request("PATCH", R"({"name":"Abc","parent_id":)" +
                                                     std::to_string(fx.root_id) + "}");
        REQUIRE(fx.pubshare_routes().handle_pubshare_update_item(patch, child.id).code == 409);
        REQUIRE(fx.pubshare.get_item(child.id)->parent_id == parent.id);
        REQUIRE(fx.pubshare.get_item(child.id)->name == "origem");
        fx.pubshare.cancel_upload(held.item.id, held.upload_token);
        REQUIRE(fx.pubshare_routes().handle_pubshare_update_item(patch, child.id).code == 200);
        REQUIRE(fx.pubshare.get_item(child.id)->parent_id == fx.root_id);
    }

    SECTION("somente um upload pode reservar o mesmo nome na raiz") {
        const auto suffix = Base62Generator::generate(12);
        auto reserve = [&](const std::string& prefix) {
            try {
                return fx.pubshare.init_upload(prefix + suffix, "text/plain", 4, std::nullopt).item.id;
            } catch (const std::runtime_error& error) {
                if (std::string(error.what()) != "NAME_CONFLICT") throw;
                return uint64_t{0};
            }
        };
        auto other = std::async(std::launch::async, reserve, "TEST-");
        const auto first = reserve("test-");
        const auto second = other.get();
        if (first) fx.pubshare.remove_item(first);
        if (second) fx.pubshare.remove_item(second);
        REQUIRE((first != 0) != (second != 0));
    }

    SECTION("repetição após perda de confirmação preserva o bloco, inclusive em disputa") {
        const auto init = fx.pubshare.init_upload("repetido", "text/plain", 4, fx.root_id);
        const auto id = init.item.id;
        auto submit = [&](const std::string& body) {
            crow::request req;
            req.body = body;
            req.add_header("X-Pubshare-Upload-Token", init.upload_token);
            return fx.pubshare_routes().handle_pubshare_upload_chunk(req, id, 0).code;
        };
        auto other = std::async(std::launch::async, submit, "abcd");
        const auto result = submit("1234");
        const auto other_result = other.get();
        REQUIRE(((result == 200 && other_result == 409) || (result == 409 && other_result == 200)));
        const std::string confirmed = result == 200 ? "1234" : "abcd";
        REQUIRE(submit(confirmed) == 200);
        REQUIRE(submit("xxxx") == 409);
        REQUIRE(fx.pubshare.get_item(id)->uploaded_chunks == 1);
        fx.pubshare.complete_upload(id, init.upload_token);
        REQUIRE(fx.pubshare.read_portion(id, 0, 4) == confirmed);
    }

    SECTION("fila durável sobrevive a remoção em cascata e reinício antes da limpeza") {
        const auto folder = fx.pubshare.create_folder("sub", fx.root_id);
        const auto init = fx.pubshare.init_upload("file", "text/plain", 4, folder.id);
        const auto id = init.item.id;
        fx.pubshare.write_chunk(id, 0, "abcd", init.upload_token);
        const auto path = std::filesystem::path("./test_pubshare_data") / std::to_string(id);
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM pubshare_items WHERE id=$1", pqxx::params{folder.id});
            REQUIRE(txn.exec("SELECT item_id FROM pubshare_pending_deletes WHERE item_id=$1",
                             pqxx::params{id}).size() == 1);
            txn.commit();
        }
        REQUIRE(std::filesystem::exists(path));
        const auto staging = path.parent_path() / ".staging";
        const auto old = staging / (".stage-" + std::string(32, 'f') + ".tmp");
        const auto recent = staging / (".stage-" + std::string(32, 'a') + ".tmp");
        std::ofstream(old) << "pending";
        std::ofstream(recent) << "pending";
        std::filesystem::last_write_time(old, std::filesystem::file_time_type::clock::now() -
                                              std::chrono::hours(3));
        PubshareManager restarted(fx.pool);
        restarted.run_cleanup();
        REQUIRE_FALSE(std::filesystem::exists(path));
        REQUIRE_FALSE(std::filesystem::exists(old));
        REQUIRE(std::filesystem::exists(recent));
        auto conn = fx.pool.acquire_connection();
        pqxx::read_transaction txn(*conn);
        REQUIRE(txn.exec("SELECT item_id FROM pubshare_pending_deletes WHERE item_id=$1",
                         pqxx::params{id}).empty());
    }

    SECTION("falha após publicar em disco não confirma dados no banco") {
        const auto init = fx.pubshare.init_upload("crash", "text/plain", 4, fx.root_id);
        const auto id = init.item.id;
        PubshareStorage storage("./test_pubshare_data", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            const auto key = txn.exec("SELECT encryption_key_wrapped FROM pubshare_items WHERE id=$1 FOR UPDATE",
                                      pqxx::params{id}).one_field().as<std::string>();
            txn.exec("INSERT INTO pubshare_upload_chunks VALUES ($1, 0)", pqxx::params{id});
            txn.exec("UPDATE pubshare_items SET uploaded_chunks=1 WHERE id=$1", pqxx::params{id});
            storage.stage_chunk(id, 0, "lost", key).publish();
            // Simulate a connection loss before commit.
            txn.abort();
        }
        REQUIRE(fx.complete(id, init.upload_token).code == 409);
        fx.pubshare.write_chunk(id, 0, "real", init.upload_token);
        REQUIRE(fx.complete(id, init.upload_token).code == 200);
        REQUIRE(fx.pubshare.read_portion(id, 0, 4) == "real");
    }

    SECTION("indisponibilidade do disco mantém a tarefa até nova tentativa") {
        const auto init = fx.pubshare.init_upload("disk", "text/plain", 4, fx.root_id);
        const auto id = init.item.id;
        fx.pubshare.write_chunk(id, 0, "data", init.upload_token);
        auto root = std::filesystem::path("./test_pubshare_data");
        const auto path = root / std::to_string(id);
        std::filesystem::rename(root / ".staging", root / ".temporarily-offline");
        fx.pubshare.cancel_upload(id, init.upload_token);
        std::filesystem::rename(root / ".temporarily-offline", root / ".staging");
        REQUIRE(std::filesystem::exists(path));
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            REQUIRE(txn.exec("UPDATE pubshare_pending_deletes SET next_attempt_at=now() "
                             "WHERE item_id=$1 AND next_attempt_at>now() AND attempts=1 RETURNING item_id",
                             pqxx::params{id}).size() == 1);
            txn.commit();
        }
        fx.pubshare.run_cleanup();
        REQUIRE_FALSE(std::filesystem::exists(path));
    }

    SECTION("uma única conexão atende configuração, upload, conclusão e consulta pública") {
        DatabasePool one(1, get_secure_conn_string(), 300);
        PubshareManager manager(one);
        const auto base = manager.get_config().used_bytes;
        REQUIRE(one.get_acquire_count() == 1);
        const auto folder = manager.create_folder("single", fx.root_id);
        const auto item = manager.init_upload("a.bin", "text/plain", 4, folder.id);
        REQUIRE(one.get_acquire_count() == 3);
        REQUIRE(manager.get_config().used_bytes == base + 4);
        manager.write_chunk(item.item.id, 0, "data", item.upload_token);
        const auto ready = manager.complete_upload(item.item.id, item.upload_token);
        REQUIRE(manager.get_item_by_public_id(ready.public_id)->id == ready.id);
        REQUIRE(manager.get_config().used_bytes == base + 4);
        manager.remove_item(folder.id);
        REQUIRE(manager.get_config().used_bytes == base);
        manager.run_cleanup();
        REQUIRE(one.get_available_count() == 1);
        REQUIRE(one.get_timeout_count() == 0);
    }

    SECTION("a inicialização HTTP reserva uma vez e não recarrega as configurações") {
        const auto start = fx.pool.get_acquire_count();
        const auto upload = fx.init_upload("quota.bin", "application/octet-stream", 4);
        REQUIRE(upload["chunk_size"].u() == PubshareStorage::CHUNK_SIZE);
        REQUIRE(fx.pool.get_acquire_count() == start + 1);
    }

    SECTION("o contador reserva bytes atomicamente e reverte disputa por capacidade") {
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE pubshare_settings SET capacity_bytes=$1 WHERE id=1",
                     pqxx::params{fx.baseline_used + 10});
            txn.commit();
        }
        DatabasePool concurrent(8, get_secure_conn_string());
        PubshareManager manager(concurrent);
        std::vector<std::future<bool>> jobs;
        for (int i = 0; i < 16; ++i) {
            jobs.emplace_back(std::async(std::launch::async, [&, i] {
                try {
                    manager.init_upload("quota-" + std::to_string(i), "text/plain", 6, fx.root_id);
                    return true;
                } catch (const std::runtime_error& error) {
                    if (std::string(error.what()) == "QUOTA_EXCEEDED") return false;
                    throw;
                }
            }));
        }
        int accepted = 0;
        for (auto& job : jobs) accepted += job.get();
        REQUIRE(accepted == 1);
        REQUIRE(manager.get_config().used_bytes == fx.baseline_used + 6);
        REQUIRE(concurrent.get_timeout_count() == 0);
        auto conn = fx.pool.acquire_connection();
        pqxx::read_transaction txn(*conn);
        REQUIRE(txn.exec("SELECT count(*) FROM pubshare_items WHERE parent_id=$1",
                         pqxx::params{fx.root_id}).one_field().as<int>() == 1);
    }

    SECTION("reserva cancelada, alteração de tamanho, rollback e reconciliação não vazam bytes") {
        const auto folder = fx.pubshare.create_folder("group", fx.root_id);
        const auto first = fx.pubshare.init_upload("a", "text/plain", 5, folder.id);
        const auto second = fx.pubshare.init_upload("b", "text/plain", 7, folder.id);
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used + 12);
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE pubshare_items SET size_bytes=10 WHERE id=$1", pqxx::params{first.item.id});
            REQUIRE(txn.exec("SELECT used_bytes FROM pubshare_settings").one_field().as<uint64_t>() ==
                    fx.baseline_used + 17);
            txn.abort();
        }
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used + 12);
        fx.pubshare.cancel_upload(second.item.id, second.upload_token);
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE pubshare_settings SET used_bytes=0 WHERE id=1");
            txn.commit();
        }
        fx.pubshare.run_cleanup();
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used + 5);
        fx.pubshare.remove_item(folder.id);
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used);
    }

    SECTION("quota considera reservas e rejeita excesso") {
        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE pubshare_settings SET capacity_bytes = $1 WHERE id = 1", pqxx::params{fx.baseline_used + 10});
            txn.commit();
        }
        auto too_big = fx.json_request("POST", R"({"name":"x.bin","size_bytes":11,"parent_id":)" + std::to_string(fx.root_id) + "}");
        REQUIRE(fx.pubshare_routes().handle_pubshare_init_upload(too_big).code == 507);

        const auto first = fx.init_upload("a.bin", "application/octet-stream", 6);
        auto second = fx.json_request("POST", R"({"name":"b.bin","size_bytes":5,"parent_id":)" + std::to_string(fx.root_id) + "}");
        REQUIRE(fx.pubshare_routes().handle_pubshare_init_upload(second).code == 507);

        fx.upload_chunk(first["id"].i(), 0, std::string(6, 'a'), first["upload_token"].s());
        REQUIRE(fx.complete(first["id"].i(), first["upload_token"].s()).code == 200);

        auto third = fx.json_request("POST", R"({"name":"c.bin","size_bytes":5,"parent_id":)" + std::to_string(fx.root_id) + "}");
        REQUIRE(fx.pubshare_routes().handle_pubshare_init_upload(third).code == 507);
    }

    SECTION("cancelar upload exige token, remove a reserva e o arquivo temporario") {
        const auto init = fx.init_upload("cancelar.bin", "application/octet-stream", 4);
        const int item_id = init["id"].i();
        const std::string token = init["upload_token"].s();
        fx.upload_chunk(item_id, 0, "abcd", token);
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used + 4);

        crow::request cancel;
        cancel.method = crow::HTTPMethod::Delete;
        cancel.add_header("X-Pubshare-Upload-Token", "errado");
        REQUIRE(fx.pubshare_routes().handle_pubshare_cancel_upload(cancel, item_id).code == 403);

        crow::request valid_cancel;
        valid_cancel.method = crow::HTTPMethod::Delete;
        valid_cancel.add_header("X-Pubshare-Upload-Token", token);
        REQUIRE(fx.pubshare_routes().handle_pubshare_cancel_upload(valid_cancel, item_id).code == 200);
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used);
        REQUIRE(fx.complete(item_id, token).code == 404);
        REQUIRE(!std::filesystem::exists("./test_pubshare_data/" + std::to_string(item_id)));
    }

    SECTION("o schema exige uma chave cifrada para cada arquivo") {
        for (const char* key : {"NULL", "''"}) {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            REQUIRE_THROWS_AS(txn.exec(
                std::string("INSERT INTO pubshare_items (public_id, parent_id, name, encryption_key_wrapped) ") +
                "VALUES ($1, $2, 'sem-chave.txt', " + key + ")",
                pqxx::params{Base62Generator::generate(24), fx.root_id}), pqxx::check_violation);
        }
    }

    SECTION("exclusão de pasta remove arquivos e devolve a quota") {
        const auto folder = fx.create_folder("Grupo");
        const int folder_id = folder["id"].i();
        const std::string content = "12345";
        const auto init = fx.init_upload("a.txt", "text/plain", content.size(), folder_id);
        fx.upload_chunk(init["id"].i(), 0, content, init["upload_token"].s());
        REQUIRE(fx.complete(init["id"].i(), init["upload_token"].s()).code == 200);
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used + content.size());

        REQUIRE(fx.pubshare_routes().handle_pubshare_delete_item(fx.json_request("DELETE", ""), folder_id).code == 200);
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used);
        REQUIRE(fx.list()["items"].size() == 0);
        REQUIRE(!std::filesystem::exists("./test_pubshare_data/" + std::to_string(init["id"].i())));
    }

    SECTION("retenção configurável apaga arquivos antigos e zero desliga a limpeza") {
        const std::string content = "abc";
        const auto init = fx.init_upload("velho.txt", "text/plain", content.size());
        fx.upload_chunk(init["id"].i(), 0, content, init["upload_token"].s());
        REQUIRE(fx.complete(init["id"].i(), init["upload_token"].s()).code == 200);

        {
            auto conn = fx.pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE pubshare_items SET completed_at = NOW() - INTERVAL '10 days' WHERE id = $1",
                     pqxx::params{init["id"].i()});
            txn.commit();
        }

        fx.pubshare.set_retention_days(0);
        fx.pubshare.run_cleanup();
        REQUIRE(fx.list()["items"].size() == 1);

        fx.pubshare.set_retention_days(7);
        fx.pubshare.run_cleanup();
        REQUIRE(fx.list()["items"].size() == 0);
        REQUIRE(fx.pubshare.get_config().used_bytes == fx.baseline_used);
        REQUIRE(!std::filesystem::exists("./test_pubshare_data/" + std::to_string(init["id"].i())));
    }
}

TEST_CASE("Pubshare - limite por arquivo", "[api][pubshare]") {
    set_test_environment("PUBSHARE_ROOT", "./test_pubshare_data");
    set_test_environment("PUBSHARE_MASTER_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    set_test_environment("PUBSHARE_MAX_FILE_BYTES", "4");
    PubshareFixture fx;

    auto exact = fx.json_request("POST", R"({"name":"ok.bin","size_bytes":4,"parent_id":)" + std::to_string(fx.root_id) + "}");
    REQUIRE(fx.pubshare_routes().handle_pubshare_init_upload(exact).code == 201);
    auto over = fx.json_request("POST", R"({"name":"grande.bin","size_bytes":5,"parent_id":)" + std::to_string(fx.root_id) + "}");
    REQUIRE(fx.pubshare_routes().handle_pubshare_init_upload(over).code == 413);
    auto empty = fx.json_request("POST", R"({"name":"vazio.bin","size_bytes":0,"parent_id":)" + std::to_string(fx.root_id) + "}");
    REQUIRE(fx.pubshare_routes().handle_pubshare_init_upload(empty).code == 400);
}
