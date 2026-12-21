#include <pqxx/pqxx>
#include "routes.hpp"
#include "FileManager.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "infrastructure/google_drive/GoogleDriveService.hpp"
#include "shared/http/request_utils.hpp"
#include "utils.hpp"

#include <algorithm>
#include <exception>
#include <iostream>
#include <limits>
#include <optional>
#include <string_view>
#include <unordered_map>
#include <unordered_set>

namespace nanika::drive {
namespace {

using http::apply_sensitive_response_headers;
using http::parse_uint64_strict;
using http::range_not_satisfiable;

}  // namespace

crow::response Routes::handle_init_file_upload(const crow::request& req) {
    try {
        auto user_id_opt = authenticate_request(req);
        if (!user_id_opt) {
            return crow::response(401, R"({"error":"Token ausente ou invalido"})");
        }
        uint64_t user_id = *user_id_opt;

        auto body = crow::json::load(req.body);
        if (!body || !body.has("folder_id") || !body.has("encrypted_name") ||
            !body.has("name_hash") || !body.has("encrypted_fdk") || !body.has("size_bytes")) {
            return crow::response(400, R"({"error":"JSON invalido"})");
        }

        std::optional<uint64_t> folder_id = std::nullopt;
        std::string enc_name;
        std::string name_hash;
        std::string encrypted_fdk;
        int64_t raw_size_bytes;
        std::string storage_provider = "local";

        std::optional<std::string> proxy_external_file_id = std::nullopt;
        std::optional<uint64_t> proxy_size_bytes = std::nullopt;
        std::optional<std::string> proxy_encrypted_fdk = std::nullopt;
        bool is_hidden = false;

        int64_t raw_total_chunks = 0;
        bool has_total_chunks = false;

        try {
            if (body.has("folder_id") && body["folder_id"].t() != crow::json::type::Null) {
                folder_id = static_cast<uint64_t>(body["folder_id"].i());
            }
            enc_name    = body["encrypted_name"].s();
            name_hash   = body["name_hash"].s();
            encrypted_fdk = body["encrypted_fdk"].s();
            raw_size_bytes = body["size_bytes"].i();

            if (body.has("storage_provider") && body["storage_provider"].t() == crow::json::type::String) {
                storage_provider = body["storage_provider"].s();
            }

            if (body.has("proxy_external_file_id") && body["proxy_external_file_id"].t() == crow::json::type::String) {
                proxy_external_file_id = body["proxy_external_file_id"].s();
            }
            if (body.has("proxy_size_bytes")) {
                int64_t proxy_size = body["proxy_size_bytes"].i();
                if (proxy_size >= 0) proxy_size_bytes = static_cast<uint64_t>(proxy_size);
            }
            if (body.has("proxy_encrypted_fdk") && body["proxy_encrypted_fdk"].t() == crow::json::type::String) {
                proxy_encrypted_fdk = body["proxy_encrypted_fdk"].s();
            }
            if (body.has("is_hidden") && body["is_hidden"].t() == crow::json::type::True) {
                is_hidden = true;
            }
            if (body.has("is_hidden") && body["is_hidden"].t() == crow::json::type::False) {
                is_hidden = false;
            }

            if (body.has("total_chunks")) {
                has_total_chunks = true;
                raw_total_chunks = body["total_chunks"].i();
            }

        } catch (const std::runtime_error&) {
            return crow::response(400, R"({"error":"Tipos de dados invalidos no JSON"})");
        }

        if (raw_size_bytes < 0) {
            return crow::response(400, R"({"error":"Valores numericos invalidos"})");
        }

        uint64_t size_bytes = static_cast<uint64_t>(raw_size_bytes);

        if (storage_provider != "local" && storage_provider != "google_drive") {
            return crow::response(400, R"({"error":"storage_provider invalido"})");
        }
        if (storage_provider == "local" && !is_local_uploads_enabled()) {
            return crow::response(403, R"({"error":"Upload local desabilitado"})");
        }

        if (storage_provider == "google_drive") {
            if (!gdrive_ || !gdrive_->is_linked(user_id)) {
                return crow::response(400, R"({"error":"Conta Google Drive nao vinculada"})");
            }

            std::string access_token;
            std::string root_folder_id;
            uint64_t best_storage_id = gdrive_->select_best_storage(user_id, size_bytes, access_token, root_folder_id);

            if (best_storage_id == 0) {
                return crow::response(507, R"({"error":"Espaço insuficiente nas contas vinculadas"})");
            }

            int file_id = file_mgr_->init_external_upload(
                user_id, folder_id, enc_name, name_hash, encrypted_fdk, size_bytes, storage_provider, best_storage_id,
                proxy_external_file_id, proxy_size_bytes, proxy_encrypted_fdk, is_hidden
            );

            crow::json::wvalue res_body;
            res_body["file_id"] = file_id;
            res_body["storage_provider"] = "google_drive";
            crow::response response(201, res_body);
            apply_sensitive_response_headers(response);
            return response;
        }

        if (!has_total_chunks) {
            return crow::response(400, R"({"error":"JSON invalido"})");
        }

        if (raw_total_chunks <= 0) {
            return crow::response(400, R"({"error":"Valores numericos invalidos"})");
        }

        int total_chunks = static_cast<int>(raw_total_chunks);

        constexpr uint64_t CHUNK_SIZE = 4ULL * 1024 * 1024;
        int expected_chunks = static_cast<int>((size_bytes + CHUNK_SIZE - 1) / CHUNK_SIZE);
        if (expected_chunks == 0) expected_chunks = 1;
        if (total_chunks != expected_chunks) {
            return crow::response(400, R"({"error":"Quantidade de chunks incompativel com o tamanho do arquivo"})");
        }

        int file_id = file_mgr_->init_upload(user_id, folder_id, enc_name, name_hash, encrypted_fdk, size_bytes, total_chunks,
                                             proxy_external_file_id, proxy_size_bytes, proxy_encrypted_fdk, is_hidden);

        return crow::response(201, R"({"file_id":)" + std::to_string(file_id) + "}");

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "FORBIDDEN") {
            return crow::response(403, R"({"error":"Proibido"})");
        }
        if (msg == "QUOTA_EXCEEDED") {
            return crow::response(402, R"({"error":"Payment Required - Quota Exceeded"})");
        }
        if (msg == "FILE_LIMIT_EXCEEDED") {
            return crow::response(403, R"({"error":"Limite de arquivos atingido"})");
        }
        if (msg == "UPLOAD_NAME_IN_USE") {
            return crow::response(409, R"({"error_code":"UPLOAD_NAME_IN_USE","error":"Já existe um envio com esse nome na pasta de destino. Retome ou cancele esse envio na fila de transferências."})");
        }
        if (msg == "FILE_ALREADY_EXISTS") {
            return crow::response(409, R"({"error":"Um arquivo com este nome já existe nesta pasta"})");
        }
        if (msg == "EXTERNAL_UPLOAD_INIT_CONFLICT") {
            return crow::response(409, R"({"error_code":"EXTERNAL_UPLOAD_INIT_CONFLICT","error":"Armazenamento externo indisponivel para iniciar upload"})");
        }
        if (msg == "GOOGLE_DRIVE_NOT_LINKED") {
            return crow::response(400, R"({"error":"Conta Google Drive nao vinculada"})");
        }
        if (msg == "GOOGLE_TOKEN_REFRESH_FAILED") {
            return crow::response(502, R"({"error":"Falha ao obter token do Google Drive"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_batch_init_uploads(const crow::request& req) {
    try {
        auto user_id_opt = authenticate_request(req);
        if (!user_id_opt) {
            return crow::response(401, R"({"error":"Token ausente ou invalido"})");
        }
        uint64_t user_id = *user_id_opt;

        auto body = crow::json::load(req.body);
        if (!body || !body.has("files") || body["files"].t() != crow::json::type::List) {
            return crow::response(400, R"({"error":"JSON invalido ou ausente array 'files'"})");
        }

        auto files_json = body["files"];
        if (files_json.size() == 0 || files_json.size() > 100) {
            return crow::response(400, R"({"error":"Lote deve ter entre 1 e 100 arquivos"})");
        }

        struct RequestContext {
            std::string client_ref;
            std::optional<uint64_t> folder_id;
            std::string name_hash;
            std::string storage_provider;
            std::optional<GoogleDriveService::BatchUploadTarget> google_target;
        };

        std::vector<BatchInitItem> batch_items;
        std::vector<RequestContext> request_contexts;
        std::unordered_set<std::string> client_refs;

        constexpr uint64_t CHUNK_SIZE = 4ULL * 1024 * 1024;

        for (const auto& item : files_json) {
            if (!item.has("client_ref") || item["client_ref"].t() != crow::json::type::String
                || item["client_ref"].s().size() == 0 || item["client_ref"].s().size() > 128
                || !item.has("encrypted_name") || !item.has("name_hash") ||
                !item.has("encrypted_fdk") || !item.has("size_bytes")) {
                return crow::response(400, R"({"error":"Metadados incompletos no lote"})");
            }

            BatchInitItem b_item;
            RequestContext context;
            try {
                context.client_ref = item["client_ref"].s();
                if (!client_refs.insert(context.client_ref).second) {
                    return crow::response(409, R"({"error":"client_ref duplicado"})");
                }
                if (item.has("folder_id") && item["folder_id"].t() != crow::json::type::Null) {
                    b_item.folder_id = static_cast<uint64_t>(item["folder_id"].i());
                }
                context.folder_id = b_item.folder_id;
                b_item.enc_name = item["encrypted_name"].s();
                b_item.name_hash = item["name_hash"].s();
                b_item.encrypted_fdk = item["encrypted_fdk"].s();
                context.name_hash = b_item.name_hash;

                int64_t raw_size = item["size_bytes"].i();
                if (raw_size < 0) return crow::response(400, R"({"error":"Valores numericos invalidos"})");
                b_item.size_bytes = static_cast<uint64_t>(raw_size);

                b_item.storage_provider = "local";
                if (item.has("storage_provider") && item["storage_provider"].t() == crow::json::type::String) {
                    b_item.storage_provider = item["storage_provider"].s();
                }
                context.storage_provider = b_item.storage_provider;

                if (b_item.storage_provider == "local") {
                    if (!is_local_uploads_enabled()) {
                        return crow::response(403, R"({"error":"Upload local desabilitado"})");
                    }
                    if (!item.has("total_chunks")) return crow::response(400, R"({"error":"Arquivos locais precisam de total_chunks"})");
                    int64_t raw_chunks = item["total_chunks"].i();
                    if (raw_chunks <= 0) return crow::response(400, R"({"error":"total_chunks invalido"})");
                    b_item.total_chunks = static_cast<int>(raw_chunks);

                    int expected_chunks = static_cast<int>((b_item.size_bytes + CHUNK_SIZE - 1) / CHUNK_SIZE);
                    if (expected_chunks == 0) expected_chunks = 1;
                    if (b_item.total_chunks != expected_chunks) {
                        return crow::response(400, R"({"error":"Quantidade de chunks incompativel"})");
                    }
                } else if (b_item.storage_provider != "google_drive") {
                    return crow::response(400, R"({"error":"storage_provider invalido"})");
                }

                if (item.has("proxy_external_file_id") && item["proxy_external_file_id"].t() == crow::json::type::String) {
                    b_item.proxy_external_file_id = item["proxy_external_file_id"].s();
                }
                if (item.has("proxy_size_bytes")) {
                    int64_t proxy_size = item["proxy_size_bytes"].i();
                    if (proxy_size >= 0) {
                        b_item.proxy_size_bytes = static_cast<uint64_t>(proxy_size);
                    }
                }
                if (item.has("proxy_encrypted_fdk") && item["proxy_encrypted_fdk"].t() == crow::json::type::String) {
                    b_item.proxy_encrypted_fdk = item["proxy_encrypted_fdk"].s();
                }
                if (item.has("is_hidden") && item["is_hidden"].t() == crow::json::type::True) {
                    b_item.is_hidden = true;
                }
                if (item.has("is_hidden") && item["is_hidden"].t() == crow::json::type::False) {
                    b_item.is_hidden = false;
                }

            } catch (const std::runtime_error&) {
                return crow::response(400, R"({"error":"Tipos de dados invalidos no JSON"})");
            }
            batch_items.push_back(b_item);
            request_contexts.push_back(std::move(context));
        }

        {
            std::unordered_set<std::string> seen_batch_keys;
            seen_batch_keys.reserve(batch_items.size());
            for (const auto& item : batch_items) {
                std::string key = item.folder_id.has_value() ? std::to_string(*item.folder_id) : "root";
                key.push_back('\n');
                key += item.name_hash;
                if (!seen_batch_keys.emplace(std::move(key)).second) {
                    return crow::response(409, R"({"error":"Colisao de arquivos detectada"})");
                }
            }
        }

        std::vector<size_t> google_indices;
        std::vector<uint64_t> google_sizes;
        for (size_t i = 0; i < batch_items.size(); ++i) {
            if (batch_items[i].storage_provider == "google_drive") {
                google_indices.push_back(i);
                google_sizes.push_back(batch_items[i].size_bytes);
            }
        }
        if (!google_indices.empty()) {
            if (!gdrive_ || !gdrive_->is_linked(user_id)) {
                return crow::response(400, R"({"error":"Conta Google Drive nao vinculada"})");
            }
            const auto assignments = gdrive_->select_batch_storages(user_id, google_sizes);
            if (assignments.size() != google_indices.size()) {
                return crow::response(507, R"({"error":"Espaço insuficiente nas contas vinculadas"})");
            }
            for (size_t i = 0; i < google_indices.size(); ++i) {
                const auto index = google_indices[i];
                batch_items[index].external_storage_id = assignments[i].storage_id;
                request_contexts[index].google_target = assignments[i];
            }
        }

        auto db_results = file_mgr_->batch_init_uploads(user_id, batch_items);

        auto context_key = [](const std::optional<uint64_t>& folder_id,
                              const std::string& name_hash,
                              const std::string& provider) {
            std::string key = folder_id.has_value() ? std::to_string(*folder_id) : "root";
            key.push_back('\n');
            key += name_hash;
            key.push_back('\n');
            key += provider;
            return key;
        };
        std::unordered_map<std::string, const RequestContext*> context_by_key;
        context_by_key.reserve(request_contexts.size());
        for (const auto& candidate : request_contexts) {
            context_by_key.emplace(
                context_key(candidate.folder_id, candidate.name_hash, candidate.storage_provider),
                &candidate);
        }

        std::vector<crow::json::wvalue> res_array;
        res_array.reserve(db_results.size());
        for (const auto& r : db_results) {
            crow::json::wvalue item_res;
            const auto found = context_by_key.find(
                context_key(r.folder_id, r.name_hash, r.storage_provider));
            if (found == context_by_key.end()) {
                throw std::runtime_error("BATCH_RESPONSE_MISMATCH");
            }
            const RequestContext* context = found->second;
            item_res["client_ref"] = context->client_ref;
            item_res["file_id"] = r.file_id;
            item_res["name_hash"] = r.name_hash;
            item_res["storage_provider"] = r.storage_provider;

            if (r.storage_provider == "google_drive") {
                if (!context->google_target.has_value()) {
                    throw std::runtime_error("BATCH_RESPONSE_MISMATCH");
                }
            }
            res_array.push_back(std::move(item_res));
        }

        crow::json::wvalue res_body;
        res_body["files"] = std::move(res_array);
        crow::response response(201, res_body);
        apply_sensitive_response_headers(response);
        return response;

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "FORBIDDEN_FOLDER") return crow::response(403, R"({"error":"Proibido acesso a pasta"})");
        if (msg == "QUOTA_EXCEEDED") return crow::response(402, R"({"error":"Payment Required - Quota Exceeded"})");
        if (msg == "FILE_LIMIT_EXCEEDED") return crow::response(403, R"({"error":"Limite de arquivos atingido"})");
        if (msg == "FILE_ALREADY_EXISTS") return crow::response(409, R"({"error":"Colisao de arquivos detectada"})");
        if (msg == "EXTERNAL_UPLOAD_INIT_CONFLICT") return crow::response(409, R"({"error_code":"EXTERNAL_UPLOAD_INIT_CONFLICT","error":"Armazenamento externo indisponivel para iniciar upload"})");
        if (msg == "BATCH_RESPONSE_MISMATCH") return crow::response(500, R"({"error":"Erro interno"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_upload_chunk(const crow::request& req, int file_id) {
    try {
        auto user_id_opt = authenticate_request(req);
        if (!user_id_opt) {
            return crow::response(401, R"({"error":"Token ausente ou invalido"})");
        }
        uint64_t user_id = *user_id_opt;

        std::string chunk_index_str = req.get_header_value("X-Chunk-Index");
        if (chunk_index_str.empty()) {
            return crow::response(400, R"({"error":"Cabecalho X-Chunk-Index ausente"})");
        }
        const auto parsed = http::parse_uint64_strict(chunk_index_str);
        if (!parsed || *parsed > std::numeric_limits<int>::max())
            return crow::response(400, R"({"error":"Índice de chunk inválido"})");
        const auto chunk_index = static_cast<int>(*parsed);
        const bool completed = file_mgr_->store_local_chunk(
            static_cast<uint64_t>(file_id), user_id, chunk_index, req.body, *chunker_);
        if (completed) {
            return crow::response(200, R"({"status":"completed"})");
        }

        return crow::response(200, R"({"status":"uploading"})");

    } catch (const pqxx::broken_connection&) {
        return crow::response(503, R"({"error":"Banco indisponível. Retome o envio."})");
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") {
            return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        }
        if (msg == "INVALID_STORAGE_PROVIDER") {
            return crow::response(400, R"({"error":"Operacao de chunks nao suportada para armazenamento externo"})");
        }
        if (msg == "UPLOAD_ALREADY_COMPLETE") {
            return crow::response(400, R"({"error":"Upload ja finalizado"})");
        }
        if (msg == "INVALID_CHUNK_INDEX") {
            return crow::response(400, R"({"error":"Indice de chunk invalido ou fora dos limites"})");
        }
        if (msg == "INVALID_CHUNK_SIZE") {
            return crow::response(400, R"({"error":"Tamanho do chunk incompatível com o tamanho reservado"})");
        }
        if (msg == "STORAGE_FULL") {
            return crow::response(507, R"({"error":"Sem espaço em disco. Libere espaço e retome o envio.","code":"STORAGE_FULL"})");
        }
        if (msg == "CHUNK_CONTENT_CONFLICT") {
            return crow::response(409, R"({"error":"O bloco confirmado tem conteúdo diferente.","code":"CHUNK_CONTENT_CONFLICT"})");
        }
        if (msg == "DATABASE_OFFLINE" || msg == "DATABASE_POOL_TIMEOUT") {
            return crow::response(503, R"({"error":"Banco indisponível. Retome o envio."})");
        }
        if (msg == "CHUNK_LOCK_TIMEOUT") {
            return crow::response(503, R"({"error":"Outro envio está confirmando o bloco. Tente novamente."})");
        }
        if (msg == "CHUNK_WRITE_FAILED") {
            return crow::response(500, R"({"error":"Falha ao gravar no disco"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_download_file(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    DownloadMetadata metadata;
    try {
        metadata = file_mgr_->get_download_metadata(
            static_cast<uint64_t>(file_id), user_id);

        NanikaTelemetry::set_file_provider(metadata.storage_provider);
        if (metadata.storage_provider == "google_drive") {
            if (!metadata.is_upload_complete) {
                return crow::response(400, R"({"error":"Upload incompleto"})");
            }
            if (!metadata.external_file_id.has_value()) {
                return crow::response(404, R"({"error":"Arquivo externo nao encontrado"})");
            }
            if (!metadata.external_storage_id.has_value()) {
                return crow::response(500, R"({"error":"Storage externo nao encontrado para este arquivo"})");
            }

            // Refresh only the storage resolved for the authenticated owner's completed file.
            if (const char* refresh = req.url_params.get("refresh")) {
                if (std::string_view(refresh) != "true")
                    return crow::response(400, R"({"error":"Parametro refresh invalido"})");
                gdrive_->invalidate_storage_caches({*metadata.external_storage_id});
            }
            const std::string access_token =
                gdrive_->get_access_token_for_storage(*metadata.external_storage_id);

            crow::json::wvalue res_body;
            res_body["storage_provider"] = "google_drive";
            res_body["external_file_id"] = *metadata.external_file_id;
            res_body["access_token"] = access_token;

            crow::response res(200, res_body);
            res.set_header("Content-Type", "application/json");
            apply_sensitive_response_headers(res);
            return res;
        }

        if (!metadata.is_upload_complete) {
            return crow::response(400, R"({"error":"Upload incompleto"})");
        }
    } catch (const GoogleDriveService::ReauthorizationRequired&) {
        crow::json::wvalue body;
        body["code"] = "GOOGLE_DRIVE_REAUTH_REQUIRED";
        body["error"] = "Abra Configurações → Armazenamento e reautorize a conta Google deste arquivo.";
        body["account_id"] = *metadata.external_storage_id;
        crow::response response(409, body);
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        if (msg == "INCOMPLETE") return crow::response(400, R"({"error":"Upload incompleto"})");
        if (msg == "GOOGLE_DRIVE_NOT_LINKED") return crow::response(400, R"({"error":"Conta Google Drive nao vinculada"})");
        if (msg == "GOOGLE_TOKEN_REFRESH_FAILED") return crow::response(502, R"({"error":"Falha ao obter token do Google Drive"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }

    auto sanitize_header_filename = [](const std::string& name) {
        std::string safe_name = name;
        for (char& c : safe_name) {
            if (c == '\r' || c == '\n' || c == '"' || static_cast<unsigned char>(c) < 32 || static_cast<unsigned char>(c) == 127) {
                c = '_';
            }
        }
        return safe_name;
    };

    const std::string cors_origin = Utils::get().get_var("CORS_ORIGIN", "http://localhost:3000");
    auto set_streaming_headers = [&cors_origin, &sanitize_header_filename](crow::response& res, size_t content_length, const std::string& file_name) {
        res.set_header("Content-Type", "application/octet-stream");
        res.set_header("Accept-Ranges", "bytes");
        res.set_header("Cache-Control", "private, no-store");
        res.set_header("Content-Length", std::to_string(content_length));
        res.set_header("Access-Control-Allow-Origin", cors_origin);
        res.set_header("Access-Control-Allow-Headers", "Range, X-Share-Password-UTF8, X-Share-Download");
        res.set_header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges, Content-Disposition, X-Share-Transfer");
        std::string safe_name = sanitize_header_filename(file_name);
        res.set_header("Content-Disposition", "attachment; filename=\"" + safe_name + "\"");
    };

    try {
        size_t total_size = chunker_->get_file_size(file_id);
        std::string range_header = req.get_header_value("Range");

        constexpr size_t MAX_FULL_DOWNLOAD_SIZE = 4 * 1024 * 1024; // 4MB

        const std::string& file_name = metadata.encrypted_name;

        if (range_header.empty()) {
            if (total_size > MAX_FULL_DOWNLOAD_SIZE) {
                return crow::response(400, R"({"error":"Arquivo muito grande para download sincrono. Use Range requests."})");
            }
            std::string content = chunker_->read_entire_file(static_cast<uint64_t>(file_id));
            const size_t content_size = content.size();
            crow::response res(200, std::move(content));
            set_streaming_headers(res, content_size, file_name);
            return res;
        }

        std::string prefix = "bytes=";
        if (range_header.find(prefix) != 0) {
            return crow::response(416);
        }

        std::string range_val = range_header.substr(prefix.length());
        size_t dash_pos = range_val.find('-');
        if (dash_pos == std::string::npos) {
            return crow::response(416);
        }

        std::string start_str = range_val.substr(0, dash_pos);
        std::string end_str = range_val.substr(dash_pos + 1);

        size_t start = 0;
        size_t end = total_size - 1;

        // "bytes=500-999" -> start=500, end=999
        // "bytes=500-"    -> start=500, end=total_size-1
        // "bytes=-500"    -> ultimos 500 bytes
        try {
            if (start_str.empty() && !end_str.empty()) {

                size_t suffix_length = std::stoull(end_str);

                if (suffix_length == 0) {
                    crow::response res(416);
                    res.set_header("Content-Range", "bytes */" + std::to_string(total_size));
                    return res;
                }
                if (suffix_length >= total_size) {
                    start = 0;
                    end = total_size - 1;
                } else {
                    start = total_size - suffix_length;
                    end = total_size - 1;
                }
            } else if (!start_str.empty()) {
                start = std::stoull(start_str);
                if (!end_str.empty()) {
                    end = std::stoull(end_str);
                }
            }
        } catch (const std::exception&) {
            crow::response res(416);
            res.set_header("Content-Range", "bytes */" + std::to_string(total_size));
            return res;
        }

        if (start >= total_size) {
            crow::response res(416);
            res.set_header("Content-Range", "bytes */" + std::to_string(total_size));
            return res;
        }

        if (end >= total_size) {
            end = total_size - 1;
        }

        if (start > end) {
            crow::response res(416);
            res.set_header("Content-Range", "bytes */" + std::to_string(total_size));
            return res;
        }

        size_t length = end - start + 1;
        if (length > 4194320) {
            return crow::response(400, R"({"error":"Range solicitado excede o limite de 4.194.320 bytes por requisicao."})");
        }
        std::string data = chunker_->read_file_portion(file_id, start, length);
        const size_t data_size = data.size();

        crow::response res(206, std::move(data));
        res.set_header("Content-Range", "bytes " + std::to_string(start) + "-" + std::to_string(end) + "/" + std::to_string(total_size));
        set_streaming_headers(res, data_size, file_name);

        return res;

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg.find("NOT_FOUND") != std::string::npos) {
            return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        }
        if (msg.find("INCOMPLETE") != std::string::npos) {
            return crow::response(400, R"({"error":"Upload incompleto"})");
        }
        if (msg.find("IO_RESOURCE_EXHAUSTED") != std::string::npos) {
            return crow::response(503, R"({"error":"Service Unavailable - IO Resource Exhausted"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_uploaded_chunks(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    try {
        std::vector<int> chunks = file_mgr_->get_uploaded_chunks(file_id, user_id);
        crow::json::wvalue res;
        res["uploaded_chunks"] = chunks;
        return crow::response(200, res);

    } catch (const std::exception& e) {
        std::string msg = e.what();
        if (msg == "NOT_FOUND") {
            return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        } else if (msg == "ALREADY_COMPLETE") {
            return crow::response(400, R"({"error":"Upload ja finalizado"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_pending_uploads(const crow::request& req) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) {
        return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    }
    uint64_t user_id = *user_id_opt;

    const char* raw_limit = req.url_params.get("limit");
    const char* raw_offset = req.url_params.get("offset");
    const auto parsed_limit = raw_limit ? parse_uint64_strict(raw_limit) : std::nullopt;
    const auto parsed_offset = parse_uint64_strict(raw_offset ? raw_offset : "0");
    if (!parsed_limit || *parsed_limit == 0 || *parsed_limit > 5000 || !parsed_offset ||
        *parsed_offset > static_cast<uint64_t>(std::numeric_limits<int>::max())) {
        return crow::response(400, R"({"error":"Parametros de paginacao invalidos"})");
    }
    const int limit = static_cast<int>(*parsed_limit);
    const int offset = static_cast<int>(*parsed_offset);

    try {
        auto pending = file_mgr_->get_pending_uploads(user_id, limit + 1, offset);
        const bool has_more = pending.size() > static_cast<std::size_t>(limit);
        if (has_more) pending.pop_back();
        crow::json::wvalue res;
        res["pending_uploads"] = std::move(pending);
        res["has_more"] = has_more;
        res["limit"] = limit;
        res["offset"] = offset;
        return crow::response(200, res);
    } catch (const std::exception& e) {
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_cancel_pending_local_upload(const crow::request& req, int file_id) {
    const auto user_id = authenticate_request(req);
    if (!user_id) return crow::response(401, R"({"error":"Token ausente ou inválido"})");
    if (file_id <= 0) return crow::response(404, R"({"error":"Upload pendente não encontrado","error_code":"UPLOAD_NOT_FOUND"})");
    if (!file_mgr_ || !chunker_) return crow::response(500, R"({"error":"Serviço de armazenamento indisponível"})");
    try {
        file_mgr_->cancel_pending_local_upload(static_cast<uint64_t>(file_id), *user_id, *chunker_);
        return crow::response(204);
    } catch (const std::exception& error) {
        const std::string code = error.what();
        if (code == "NOT_FOUND") return crow::response(404, R"({"error":"Upload pendente não encontrado","error_code":"UPLOAD_NOT_FOUND"})");
        if (code == "CHUNK_LOCK_TIMEOUT") return crow::response(503, R"({"error":"Envio ocupado. Tente novamente."})");
        if (code == "UPLOAD_COMPLETE") return crow::response(409, R"({"error":"Upload já finalizado"})");
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

crow::response Routes::handle_get_pending_upload_recovery_prefix(const crow::request& req, int file_id) {
    auto user_id_opt = authenticate_request(req);
    if (!user_id_opt) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (!file_mgr_ || !chunker_) return crow::response(500, R"({"error":"Servico de armazenamento nao configurado"})");

    try {
        file_mgr_->require_pending_local_recovery_file(static_cast<uint64_t>(file_id), *user_id_opt);

        const std::string range = req.get_header_value("Range");
        if (range.empty()) return crow::response(400, R"({"error":"Cabecalho Range obrigatorio"})");
        constexpr std::string_view prefix = "bytes=";
        if (range.rfind(prefix, 0) != 0) return range_not_satisfiable(0);

        const std::string_view value(range.data() + prefix.size(), range.size() - prefix.size());
        const size_t dash = value.find('-');
        if (dash == std::string_view::npos || value.find('-', dash + 1) != std::string_view::npos) {
            return range_not_satisfiable(0);
        }
        const auto start = parse_uint64_strict(value.substr(0, dash));
        const auto end = parse_uint64_strict(value.substr(dash + 1));
        if (!start || !end || *start != 0 || *end >= FileChunker::MAX_CHUNK_SIZE) {
            return range_not_satisfiable(0);
        }

        const uint64_t physical_size = chunker_->get_file_size(static_cast<uint64_t>(file_id));
        if (physical_size == 0) throw std::runtime_error("NOT_FOUND_ON_DISK");
        const uint64_t physical_end = std::min(*end, physical_size - 1);
        const size_t requested_length = static_cast<size_t>(physical_end + 1);
        std::string content = chunker_->read_file_portion(
            static_cast<uint64_t>(file_id), 0, requested_length);
        if (content.empty()) throw std::runtime_error("NOT_FOUND_ON_DISK");
        const size_t content_size = content.size();

        crow::response response(206, std::move(content));
        response.set_header("Content-Type", "application/octet-stream");
        response.set_header("Accept-Ranges", "bytes");
        response.set_header("Content-Length", std::to_string(content_size));
        response.set_header("Content-Range", "bytes 0-" + std::to_string(content_size - 1) + "/" +
                            std::to_string(physical_size));
        response.set_header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
        apply_sensitive_response_headers(response);
        return response;
    } catch (const std::exception& error) {
        const std::string code = error.what();
        if (code == "NOT_FOUND") return crow::response(404, R"({"error":"Arquivo nao encontrado"})");
        if (code == "UPLOAD_COMPLETE") return crow::response(409, R"({"error":"Upload ja finalizado"})");
        if (code == "STORAGE_PROVIDER_MISMATCH") {
            return crow::response(400, R"({"error":"Arquivo nao pertence ao armazenamento local"})");
        }
        if (code == "RECOVERY_CHUNK_ZERO_MISSING" || code == "NOT_FOUND_ON_DISK") {
            return crow::response(409, R"({"error":"Contexto de recovery indisponivel"})");
        }
        if (code == "IO_RESOURCE_EXHAUSTED") {
            return crow::response(503, R"({"error":"Recurso de armazenamento indisponivel"})");
        }
        return crow::response(500, R"({"error":"Erro interno"})");
    }
}

void Routes::register_transfers(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/files").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_init_file_upload(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/batch-init").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req) {
        auto res = handle_batch_init_uploads(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/chunks").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_upload_chunk(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/download").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int file_id) {
        return handle_download_file(req, file_id);
    });

    CROW_ROUTE(app, "/files/<int>/uploaded-chunks").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_get_uploaded_chunks(req, file_id);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/pending-uploads").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) {
        auto res = handle_get_pending_uploads(req);
        res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/pending-upload").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int file_id) {
        auto res = handle_cancel_pending_local_upload(req, file_id);
        if (res.code != 204) res.set_header("Content-Type", "application/json");
        return res;
    });

    CROW_ROUTE(app, "/files/<int>/pending-upload-recovery-prefix").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int file_id) {
        return handle_get_pending_upload_recovery_prefix(req, file_id);
    });
}

}  // namespace nanika::drive
