#include "routes.hpp"
#include "PubshareManager.hpp"
#include "shared/http/JsonBuffer.hpp"
#include "shared/http/request_utils.hpp"

#include <algorithm>
#include <stdexcept>
#include <limits>
#include <utility>
#include <vector>

namespace nanika::pubshare {
namespace {

using http::parse_uint64_strict;
using http::range_not_satisfiable;

std::optional<uint64_t> json_optional_id(const crow::json::rvalue& body, const char* key) {
    if (!body.has(key) || body[key].t() == crow::json::type::Null) return std::nullopt;
    if (body[key].t() != crow::json::type::Number) {
        throw std::runtime_error("BAD_REQUEST");
    }
    const uint64_t value = body[key].u();
    if (value == 0) throw std::runtime_error("BAD_REQUEST");
    return value;
}

crow::json::wvalue pubshare_item_json(const PubshareManager::Item& item) {
    crow::json::wvalue body;
    body["id"] = item.id;
    body["public_id"] = item.public_id;
    body["parent_id"] = item.parent_id.has_value()
        ? crow::json::wvalue(*item.parent_id)
        : crow::json::wvalue(nullptr);
    body["is_folder"] = item.is_folder;
    body["name"] = item.name;
    body["mime_type"] = item.mime_type;
    body["size_bytes"] = item.size_bytes;
    body["status"] = item.status;
    body["total_chunks"] = item.total_chunks;
    body["uploaded_chunks"] = item.uploaded_chunks;
    body["has_thumbnail"] = item.has_thumbnail;
    if (!item.icon.empty()) body["icon"] = item.icon;
    body["created_at"] = item.created_at;
    body["updated_at"] = item.updated_at;
    return body;
}

void append_pubshare_item_json(const PubshareManager::Item& item, http::JsonBuffer& out) {
    out.append_raw(R"({"id":)");
    out.append_uint(item.id);
    out.append_raw(R"(,"public_id":)");
    out.append_string(item.public_id);
    out.append_raw(R"(,"parent_id":)");
    if (item.parent_id.has_value()) out.append_uint(*item.parent_id);
    else out.append_null();
    out.append_raw(R"(,"is_folder":)");
    out.append_bool(item.is_folder);
    out.append_raw(R"(,"name":)");
    out.append_string(item.name);
    out.append_raw(R"(,"mime_type":)");
    out.append_string(item.mime_type);
    out.append_raw(R"(,"size_bytes":)");
    out.append_uint(item.size_bytes);
    out.append_raw(R"(,"status":)");
    out.append_string(item.status);
    out.append_raw(R"(,"total_chunks":)");
    out.append_int(item.total_chunks);
    out.append_raw(R"(,"uploaded_chunks":)");
    out.append_int(item.uploaded_chunks);
    out.append_raw(R"(,"has_thumbnail":)");
    out.append_bool(item.has_thumbnail);
    if (!item.icon.empty()) {
        out.append_raw(R"(,"icon":)");
        out.append_string(item.icon);
    }
    out.append_raw(R"(,"created_at":)");
    out.append_string(item.created_at);
    out.append_raw(R"(,"updated_at":)");
    out.append_string(item.updated_at);
    out.append_char('}');
}

std::string pubshare_upload_token(const crow::request& req) {
    std::string token = req.get_header_value("X-Pubshare-Upload-Token");
    if (!token.empty()) return token;
    const std::string authorization = req.get_header_value("Authorization");
    constexpr const char* bearer_prefix = "Bearer ";
    if (authorization.rfind(bearer_prefix, 0) == 0) {
        return authorization.substr(std::char_traits<char>::length(bearer_prefix));
    }
    return {};
}

crow::response pubshare_error_response(const std::string& code) {
    int status = 500;
    std::string message = "Erro interno";
    if (code == "NOT_FOUND" || code == "NOT_FOUND_ON_DISK") { status = 404; message = "Item nao encontrado"; }
    else if (code == "NAME_CONFLICT") { status = 409; message = "Ja existe um item com esse nome"; }
    else if (code == "PARENT_NOT_FOUND") { status = 404; message = "Pasta de destino nao encontrada"; }
    else if (code == "PARENT_NOT_FOLDER") { status = 400; message = "O destino nao e uma pasta"; }
    else if (code == "QUOTA_EXCEEDED") { status = 507; message = "O pubshare esta sem espaco"; }
    else if (code == "FILE_TOO_LARGE") { status = 413; message = "Arquivo maior que o limite permitido"; }
    else if (code == "THUMBNAIL_TOO_LARGE") { status = 413; message = "Miniatura maior que o limite"; }
    else if (code == "CHUNK_CONTENT_CONFLICT") { status = 409; message = "Bloco já confirmado com conteúdo diferente"; }
    else if (code == "UPLOAD_OUT_OF_ORDER") { status = 409; message = "Envie os blocos em ordem"; }
    else if (code == "UPLOAD_TOKEN_INVALID") { status = 403; message = "Token de upload invalido"; }
    else if (code == "UPLOAD_INCOMPLETE") { status = 409; message = "Upload incompleto"; }
    else if (code == "UPLOAD_NOT_READY") { status = 409; message = "Upload nao esta em andamento"; }
    else if (code == "PUBSHARE_DISABLED") { status = 503; message = "Pubshare desabilitado"; }
    else if (code == "BAD_REQUEST") { status = 400; message = "Requisicao invalida"; }
    else if (code == "STORAGE_WRITE_FAILED") { status = 500; message = "Falha ao gravar o arquivo"; }
    crow::json::wvalue body;
    body["code"] = status == 500 ? "INTERNAL_ERROR" : code;
    body["error"] = message;
    auto response = crow::response(status, body);
    response.set_header("Content-Type", "application/json");
    response.set_header("Cache-Control", "no-store");
    return response;
}

bool pubshare_inline_mime(const std::string& mime) {
    if (mime == "application/pdf") return true;
    if (mime.rfind("image/", 0) == 0 && mime != "image/svg+xml") return true;
    if (mime.rfind("video/", 0) == 0) return true;
    if (mime.rfind("audio/", 0) == 0) return true;
    return false;
}

std::string pubshare_safe_filename(const std::string& name) {
    std::string safe;
    safe.reserve(name.size());
    for (const char c : name) {
        const unsigned char byte = static_cast<unsigned char>(c);
        if (byte < 32 || byte == 127 || c == '"' || c == '\\') safe.push_back('_');
        else safe.push_back(c);
    }
    return safe.empty() ? "arquivo" : safe;
}

}  // namespace

Routes::Routes(PubshareManager* manager, http::AuthenticateRequest authenticate_request)
    : manager_(manager), authenticate_request_(std::move(authenticate_request)) {}

crow::response Routes::handle_pubshare_config(const crow::request& req) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    try {
        const auto config = manager_->get_config();
        crow::json::wvalue body;
        body["enabled"] = config.enabled;
        body["capacity_bytes"] = config.capacity_bytes;
        body["used_bytes"] = config.used_bytes;
        body["available_bytes"] = config.used_bytes >= config.capacity_bytes
            ? 0 : config.capacity_bytes - config.used_bytes;
        body["max_file_bytes"] = config.max_file_bytes;
        body["chunk_size"] = config.chunk_size;
        body["retention_days"] = config.retention_days;

        bool is_admin = false;
        if (const auto user_id = authenticate_request_(req)) {
            is_admin = manager_->is_admin(*user_id);
        }
        body["is_admin"] = is_admin;
        auto response = crow::response(200, body);
        response.set_header("Content-Type", "application/json");
        response.set_header("Cache-Control", "no-store");
        return response;
    } catch (const std::exception&) {
        return crow::response(500, R"({"error":"Erro ao carregar o pubshare"})");
    }
}

crow::response Routes::handle_pubshare_items(const crow::request& req) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    try {
        auto read_query_value = [&req](const std::string& key) -> std::string {
            if (const char* value = req.url_params.get(key.c_str())) return value;
            const size_t query_pos = req.url.find('?');
            if (query_pos == std::string::npos) return "";
            size_t cursor = query_pos + 1;
            while (cursor <= req.url.size()) {
                const size_t ampersand = req.url.find('&', cursor);
                const std::string pair = req.url.substr(
                    cursor, ampersand == std::string::npos ? std::string::npos : ampersand - cursor);
                const size_t equals = pair.find('=');
                if (equals != std::string::npos && pair.substr(0, equals) == key) {
                    return pair.substr(equals + 1);
                }
                if (ampersand == std::string::npos) break;
                cursor = ampersand + 1;
            }
            return "";
        };

        std::optional<uint64_t> parent_id;
        const std::string raw_parent = read_query_value("parent_id");
        if (!raw_parent.empty() && raw_parent != "0") {
            parent_id = parse_uint64_strict(raw_parent);
            if (!parent_id.has_value()) throw std::runtime_error("BAD_REQUEST");
        }
        const auto raw_limit = read_query_value("limit");
        const auto limit = parse_uint64_strict(raw_limit.empty() ? "1000" : raw_limit);
        const auto order = read_query_value("order");
        const bool mixed = order == "name";
        const auto after_name = read_query_value("after_name");
        const auto after_folder = read_query_value("after_folder");
        if (!limit || !*limit || *limit > 1000 || after_name.size() > 255 ||
            (parent_id && *parent_id > static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) ||
            (!order.empty() && !mixed) || (!after_name.empty() && !mixed && after_folder.empty()) ||
            (!after_folder.empty() && after_folder != "0" && after_folder != "1"))
            throw std::runtime_error("BAD_REQUEST");

        const auto page = manager_->list_items(parent_id, read_query_value("q"),
            static_cast<int>(*limit), mixed, after_name, after_folder == "1");
        http::JsonBuffer out(page.items.size() * 256 + 64);
        out.append_raw(R"({"items":[)");
        for (std::size_t i = 0; i < page.items.size(); ++i) {
            if (i) out.append_char(',');
            append_pubshare_item_json(page.items[i], out);
        }
        out.append_raw(R"(],"breadcrumbs":[)");
        for (std::size_t i = 0; i < page.ancestors.size(); ++i) {
            if (i) out.append_char(',');
            append_pubshare_item_json(page.ancestors[i], out);
        }
        out.append_raw(R"(],"has_more":)");
        out.append_bool(page.has_more);
        out.append_raw(R"(,"has_other_folders":)");
        out.append_bool(page.has_other_folders);
        out.append_char('}');
        auto response = crow::response(200, out.take());
        response.set_header("Content-Type", "application/json");
        response.set_header("Cache-Control", "no-store");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_tree(const crow::request& req) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    const char* cursor = req.url_params.get("after_id");
    const char* size = req.url_params.get("limit");
    const auto after = parse_uint64_strict(cursor ? cursor : "0");
    const auto limit = parse_uint64_strict(size ? size : "500");
    if (!after || *after > static_cast<uint64_t>(std::numeric_limits<int64_t>::max()) ||
        !limit || *limit == 0 || *limit > 500) return pubshare_error_response("BAD_REQUEST");
    try {
        std::optional<uint64_t> exclude_parent;
        if (const auto* raw = req.url_params.get("exclude_parent_id")) {
            exclude_parent = parse_uint64_strict(raw);
            if (!exclude_parent || *exclude_parent > static_cast<uint64_t>(std::numeric_limits<int64_t>::max()))
                return pubshare_error_response("BAD_REQUEST");
        }
        auto items = manager_->list_page(*after, static_cast<int>(*limit) + 1, exclude_parent);
        const bool more = items.size() > *limit;
        if (more) items.pop_back();
        http::JsonBuffer out(items.size() * 256 + 32);
        out.append_raw(R"({"items":[)");
        for (std::size_t idx = 0; idx < items.size(); ++idx) {
            if (idx > 0) out.append_char(',');
            append_pubshare_item_json(items[idx], out);
        }
        out.append_raw(R"(],"has_more":)");
        out.append_bool(more);
        out.append_char('}');
        auto response = crow::response(200, out.take());
        response.set_header("Content-Type", "application/json");
        response.set_header("Cache-Control", "no-store");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_create_folder(const crow::request& req) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    try {
        const auto body = crow::json::load(req.body);
        if (!body || body.t() != crow::json::type::Object ||
            !body.has("name") || body["name"].t() != crow::json::type::String) {
            return pubshare_error_response("BAD_REQUEST");
        }
        const auto parent_id = json_optional_id(body, "parent_id");
        std::string icon;
        if (body.has("icon") && body["icon"].t() != crow::json::type::Null) {
            if (body["icon"].t() != crow::json::type::String) {
                return pubshare_error_response("BAD_REQUEST");
            }
            icon = body["icon"].s();
        }
        const auto item = manager_->create_folder(body["name"].s(), parent_id, icon);
        auto response = crow::response(201, pubshare_item_json(item));
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_folders(const crow::request& req) {
    (void)req;
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    try {
        auto folders = manager_->list_folders();
        std::vector<crow::json::wvalue> folder_json;
        folder_json.reserve(folders.size());
        for (const auto& folder : folders) folder_json.push_back(pubshare_item_json(folder));
        crow::json::wvalue body;
        body["folders"] = std::move(folder_json);
        auto response = crow::response(200, body);
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_public_item(const crow::request& req,
                                                       const std::string& public_id) {
    (void)req;
    NanikaTelemetry::set_file_provider("local");
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    try {
        const auto item = manager_->get_item_by_public_id(public_id);
        if (!item.has_value() || item->status != "ready") {
            return pubshare_error_response("NOT_FOUND");
        }
        auto response = crow::response(200, pubshare_item_json(*item));
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_update_item(const crow::request& req, int item_id) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    if (item_id <= 0) return pubshare_error_response("BAD_REQUEST");
    try {
        const auto body = crow::json::load(req.body);
        if (!body || body.t() != crow::json::type::Object) {
            return pubshare_error_response("BAD_REQUEST");
        }
        const bool has_name = body.has("name");
        const bool has_parent = body.has("parent_id");
        const bool has_icon = body.has("icon");
        if (!has_name && !has_parent && !has_icon) return pubshare_error_response("BAD_REQUEST");
        if (has_name && body["name"].t() != crow::json::type::String) {
            return pubshare_error_response("BAD_REQUEST");
        }
        std::string icon_value;
        if (has_icon) {
            if (body["icon"].t() == crow::json::type::Null) {
                icon_value.clear();
            } else if (body["icon"].t() == crow::json::type::String) {
                icon_value = body["icon"].s();
            } else {
                return pubshare_error_response("BAD_REQUEST");
            }
        }

        PubshareManager::ItemUpdate update;
        update.move = has_parent;
        if (has_parent) update.parent_id = json_optional_id(body, "parent_id");
        if (has_name) update.name = body["name"].s();
        if (has_icon) update.icon = icon_value;
        const auto item = manager_->update_item(static_cast<uint64_t>(item_id), update);
        auto response = crow::response(200, pubshare_item_json(item));
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_delete_item(const crow::request& req, int item_id) {
    (void)req;
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    if (item_id <= 0) return pubshare_error_response("BAD_REQUEST");
    try {
        manager_->remove_item(static_cast<uint64_t>(item_id));
        return crow::response(200, R"({"deleted":true})");
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_init_upload(const crow::request& req) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    try {
        const auto body = crow::json::load(req.body);
        if (!body || body.t() != crow::json::type::Object ||
            !body.has("name") || body["name"].t() != crow::json::type::String ||
            !body.has("size_bytes") || body["size_bytes"].t() != crow::json::type::Number) {
            return pubshare_error_response("BAD_REQUEST");
        }
        const uint64_t size_bytes = body["size_bytes"].u();
        const std::string mime_type = body.has("mime_type") &&
                body["mime_type"].t() == crow::json::type::String
            ? std::string(body["mime_type"].s()) : std::string("application/octet-stream");
        const auto parent_id = json_optional_id(body, "parent_id");
        auto init = manager_->init_upload(body["name"].s(), mime_type, size_bytes, parent_id);

        crow::json::wvalue response_body = pubshare_item_json(init.item);
        response_body["upload_token"] = init.upload_token;
        response_body["chunk_size"] = init.chunk_size;
        auto response = crow::response(201, response_body);
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_upload_chunk(const crow::request& req, int item_id,
                                                       int chunk_index) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    if (item_id <= 0 || chunk_index < 0) return pubshare_error_response("BAD_REQUEST");
    if (req.body.size() > PubshareStorage::CHUNK_SIZE) {
        return pubshare_error_response("BAD_REQUEST");
    }
    try {
        const std::string token = pubshare_upload_token(req);
        if (token.empty() || token.size() > 128) return pubshare_error_response("UPLOAD_TOKEN_INVALID");
        manager_->write_chunk(static_cast<uint64_t>(item_id), chunk_index, req.body, token);
        auto response = crow::response(200, R"({"uploaded":true})");
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_upload_thumbnail(const crow::request& req,
                                                          int item_id) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    if (item_id <= 0) return pubshare_error_response("BAD_REQUEST");
    try {
        const std::string token = pubshare_upload_token(req);
        if (token.empty() || token.size() > 128) return pubshare_error_response("UPLOAD_TOKEN_INVALID");
        manager_->write_thumbnail(
            static_cast<uint64_t>(item_id), req.body,
            req.get_header_value("Content-Type"), token);
        return crow::response(200, R"({"updated":true})");
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_item_thumbnail(const crow::request& req,
                                                         int item_id) {
    (void)req;
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    if (item_id <= 0) return pubshare_error_response("BAD_REQUEST");
    try {
        auto thumbnail = manager_->read_thumbnail(static_cast<uint64_t>(item_id));
        if (!thumbnail.has_value()) return pubshare_error_response("NOT_FOUND");
        const size_t thumbnail_size = thumbnail->data.size();
        auto response = crow::response(200, std::move(thumbnail->data));
        response.set_header("Content-Type", thumbnail->mime_type);
        response.set_header("Content-Length", std::to_string(thumbnail_size));
        response.set_header("Cache-Control", "public, max-age=31536000, immutable");
        response.set_header("X-Content-Type-Options", "nosniff");
        response.set_header("X-Robots-Tag", "noindex");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_complete_upload(const crow::request& req, int item_id) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    if (item_id <= 0) return pubshare_error_response("BAD_REQUEST");
    try {
        const std::string token = pubshare_upload_token(req);
        if (token.empty() || token.size() > 128) return pubshare_error_response("UPLOAD_TOKEN_INVALID");
        const auto item = manager_->complete_upload(static_cast<uint64_t>(item_id), token);
        auto response = crow::response(200, pubshare_item_json(item));
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::handle_pubshare_cancel_upload(const crow::request& req, int item_id) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    if (item_id <= 0) return pubshare_error_response("BAD_REQUEST");
    try {
        const std::string token = pubshare_upload_token(req);
        if (token.empty() || token.size() > 128) return pubshare_error_response("UPLOAD_TOKEN_INVALID");
        manager_->cancel_upload(static_cast<uint64_t>(item_id), token);
        return crow::response(200, R"({"cancelled":true})");
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

crow::response Routes::serve_pubshare_file(const crow::request& req, int item_id,
                                               bool inline_content) {
    NanikaTelemetry::set_file_provider("local");
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    if (item_id <= 0) return pubshare_error_response("BAD_REQUEST");

    try {
        const auto file = manager_->open_readable_file(static_cast<uint64_t>(item_id));
        const auto& item = file.item();
        const uint64_t total_size = item.size_bytes;
        constexpr uint64_t MAX_FULL_DOWNLOAD = 8ULL * 1024 * 1024;
        constexpr uint64_t MAX_RANGE = 8ULL * 1024 * 1024;
        const std::string range_header = req.get_header_value("Range");
        const bool safe_inline = inline_content && pubshare_inline_mime(item.mime_type);

        auto apply_headers = [&](crow::response& response, const std::string& content_type,
                                 const std::string& disposition, size_t length) {
            response.set_header("Content-Type", content_type);
            response.set_header("Content-Length", std::to_string(length));
            response.set_header("Accept-Ranges", "bytes");
            response.set_header("Content-Disposition",
                                disposition + "; filename=\"" + pubshare_safe_filename(item.name) + "\"");
            response.set_header("X-Content-Type-Options", "nosniff");
            response.set_header("Content-Security-Policy", "sandbox");
            response.set_header("X-Robots-Tag", "noindex");
            response.set_header("Cache-Control", "private, max-age=0, no-store");
        };

        if (range_header.empty()) {
            if (total_size > MAX_FULL_DOWNLOAD) {
                return crow::response(400, R"({"error":"Arquivo grande; use Range requests.","code":"RANGE_REQUIRED"})");
            }
            std::string content = manager_->read_portion(file, 0, total_size);
            const size_t content_size = content.size();
            crow::response response(200, std::move(content));
            apply_headers(response,
                          safe_inline ? item.mime_type : "application/octet-stream",
                          safe_inline ? "inline" : "attachment",
                          content_size);
            return response;
        }

        if (range_header.rfind("bytes=", 0) != 0) return range_not_satisfiable(total_size);
        const std::string range_value = range_header.substr(6);
        const size_t dash = range_value.find('-');
        if (dash == std::string::npos) return range_not_satisfiable(total_size);

        uint64_t start = 0;
        uint64_t end = total_size - 1;
        try {
            const std::string start_text = range_value.substr(0, dash);
            const std::string end_text = range_value.substr(dash + 1);
            if (start_text.empty()) {
                if (end_text.empty()) return range_not_satisfiable(total_size);
                const uint64_t suffix = std::stoull(end_text);
                if (suffix == 0) return range_not_satisfiable(total_size);
                start = suffix >= total_size ? 0 : total_size - suffix;
            } else {
                start = std::stoull(start_text);
                if (end_text.empty()) {
                    end = std::min(total_size - 1, start + MAX_RANGE - 1);
                } else {
                    end = std::stoull(end_text);
                }
            }
        } catch (const std::exception&) {
            return range_not_satisfiable(total_size);
        }

        if (start >= total_size) return range_not_satisfiable(total_size);
        if (end >= total_size) end = total_size - 1;
        if (end < start) return range_not_satisfiable(total_size);
        if (end - start + 1 > MAX_RANGE) end = start + MAX_RANGE - 1;
        const uint64_t length = end - start + 1;

        std::string content = manager_->read_portion(file, start, length);
        const size_t content_size = content.size();
        crow::response response(206, std::move(content));
        response.set_header("Content-Range",
                            "bytes " + std::to_string(start) + "-" + std::to_string(end) + "/" +
                            std::to_string(total_size));
        apply_headers(response,
                      safe_inline ? item.mime_type : "application/octet-stream",
                      safe_inline ? "inline" : "attachment",
                      content_size);
        return response;
    } catch (const std::exception& error) {
        const std::string code = error.what();
        if (code == "NOT_FOUND" || code == "NOT_FOUND_ON_DISK") {
            return pubshare_error_response("NOT_FOUND");
        }
        return pubshare_error_response(code);
    }
}

crow::response Routes::handle_pubshare_download(const crow::request& req, int item_id) {
    return serve_pubshare_file(req, item_id, false);
}

crow::response Routes::handle_pubshare_content(const crow::request& req, int item_id) {
    return serve_pubshare_file(req, item_id, true);
}

crow::response Routes::handle_pubshare_settings(const crow::request& req) {
    if (!manager_) return pubshare_error_response("PUBSHARE_DISABLED");
    const auto user_id = authenticate_request_(req);
    if (!user_id.has_value()) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (!manager_->is_admin(*user_id)) {
        return crow::response(403, R"({"error":"Apenas administradores podem alterar o pubshare"})");
    }
    try {
        const auto body = crow::json::load(req.body);
        if (!body || body.t() != crow::json::type::Object ||
            !body.has("retention_days") ||
            body["retention_days"].t() != crow::json::type::Number) {
            return pubshare_error_response("BAD_REQUEST");
        }
        const auto number_type = body["retention_days"].nt();
        if (number_type != crow::json::num_type::Signed_integer &&
            number_type != crow::json::num_type::Unsigned_integer) {
            return pubshare_error_response("BAD_REQUEST");
        }
        const int days = body["retention_days"].i();
        manager_->set_retention_days(days);
        crow::json::wvalue response_body;
        response_body["retention_days"] = days;
        auto response = crow::response(200, response_body);
        response.set_header("Content-Type", "application/json");
        return response;
    } catch (const std::exception& error) {
        return pubshare_error_response(error.what());
    }
}

void Routes::register_routes(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/pubshare/config").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        return handle_pubshare_config(req);
    });

    CROW_ROUTE(app, "/pubshare/public/<string>").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, const std::string& public_id) {
        return handle_pubshare_public_item(req, public_id);
    });

    CROW_ROUTE(app, "/pubshare/items").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        return handle_pubshare_items(req);
    });

    CROW_ROUTE(app, "/pubshare/tree").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        return handle_pubshare_tree(req);
    });

    CROW_ROUTE(app, "/pubshare/folders").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        return handle_pubshare_create_folder(req);
    });

    CROW_ROUTE(app, "/pubshare/folders").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        return handle_pubshare_folders(req);
    });

    CROW_ROUTE(app, "/pubshare/items/<int>").methods(crow::HTTPMethod::Patch)
    ([this](const crow::request& req, int item_id) {
        return handle_pubshare_update_item(req, item_id);
    });

    CROW_ROUTE(app, "/pubshare/items/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int item_id) {
        return handle_pubshare_delete_item(req, item_id);
    });

    CROW_ROUTE(app, "/pubshare/uploads").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        return handle_pubshare_init_upload(req);
    });

    CROW_ROUTE(app, "/pubshare/uploads/<int>/chunks/<int>").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req, int item_id, int chunk_index) {
        return handle_pubshare_upload_chunk(req, item_id, chunk_index);
    });

    CROW_ROUTE(app, "/pubshare/uploads/<int>/complete").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int item_id) {
        return handle_pubshare_complete_upload(req, item_id);
    });

    CROW_ROUTE(app, "/pubshare/uploads/<int>/thumbnail").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req, int item_id) {
        return handle_pubshare_upload_thumbnail(req, item_id);
    });

    CROW_ROUTE(app, "/pubshare/uploads/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int item_id) {
        return handle_pubshare_cancel_upload(req, item_id);
    });

    CROW_ROUTE(app, "/pubshare/items/<int>/download").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int item_id) {
        return handle_pubshare_download(req, item_id);
    });

    CROW_ROUTE(app, "/pubshare/items/<int>/content").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int item_id) {
        return handle_pubshare_content(req, item_id);
    });

    CROW_ROUTE(app, "/pubshare/items/<int>/thumbnail").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int item_id) {
        return handle_pubshare_item_thumbnail(req, item_id);
    });

    CROW_ROUTE(app, "/pubshare/settings").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req) {
        return handle_pubshare_settings(req);
    });
}

}  // namespace nanika::pubshare
