#pragma once

#include "app/CrowApp.hpp"
#include "shared/http/authenticate_request.hpp"

#include <cstdint>
#include <string>

class PubshareManager;

namespace nanika::pubshare {

class Routes {
public:
    Routes() = default;
    Routes(PubshareManager* manager, http::AuthenticateRequest authenticate_request);

    void register_routes(NanikaCrowApp& app);

    crow::response handle_pubshare_config(const crow::request& req);
    crow::response handle_pubshare_items(const crow::request& req);
    crow::response handle_pubshare_tree(const crow::request& req);
    crow::response handle_pubshare_create_folder(const crow::request& req);
    crow::response handle_pubshare_folders(const crow::request& req);
    crow::response handle_pubshare_public_item(const crow::request& req, const std::string& public_id);
    crow::response handle_pubshare_update_item(const crow::request& req, int item_id);
    crow::response handle_pubshare_delete_item(const crow::request& req, int item_id);
    crow::response handle_pubshare_init_upload(const crow::request& req);
    crow::response handle_pubshare_upload_chunk(const crow::request& req, int item_id, int chunk_index);
    crow::response handle_pubshare_complete_upload(const crow::request& req, int item_id);
    crow::response handle_pubshare_upload_thumbnail(const crow::request& req, int item_id);
    crow::response handle_pubshare_item_thumbnail(const crow::request& req, int item_id);
    crow::response handle_pubshare_cancel_upload(const crow::request& req, int item_id);
    crow::response handle_pubshare_download(const crow::request& req, int item_id);
    crow::response handle_pubshare_content(const crow::request& req, int item_id);
    crow::response handle_pubshare_settings(const crow::request& req);

private:
    crow::response serve_pubshare_file(const crow::request& req, int item_id, bool inline_content);

    PubshareManager* manager_ = nullptr;
    http::AuthenticateRequest authenticate_request_;
};

}  // namespace nanika::pubshare
