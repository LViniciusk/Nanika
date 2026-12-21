#pragma once

#include "app/CrowApp.hpp"
#include "shared/http/authenticate_request.hpp"

class KasumiVaultService;

namespace nanika::kasumi {

class Routes {
public:
    Routes() = default;
    Routes(KasumiVaultService* vault, bool enabled, http::AuthenticateRequest authenticate_request);

    void register_routes(NanikaCrowApp& app);

private:
    crow::response handle_kasumi_config(const crow::request& req);
    crow::response handle_kasumi_list_vaults(const crow::request& req);
    crow::response handle_kasumi_link_vault(const crow::request& req);
    crow::response handle_kasumi_delete_vault(const crow::request& req, int vault_id);
    crow::response handle_kasumi_warm_paths(const crow::request& req, int vault_id);
    crow::response handle_kasumi_list_objects(const crow::request& req, int vault_id);
    crow::response handle_kasumi_get_object(const crow::request& req, int vault_id, bool prefix_only = false);

    KasumiVaultService* kasumi_vault_ = nullptr;
    bool enabled_ = false;
    http::AuthenticateRequest authenticate_request_;
};

}  // namespace nanika::kasumi
