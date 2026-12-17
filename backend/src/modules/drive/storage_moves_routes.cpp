#include "routes.hpp"
#include "FileManager.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "infrastructure/google_drive/GoogleDriveService.hpp"
#include "shared/http/request_utils.hpp"

#include <algorithm>
#include <exception>
#include <optional>
#include <string_view>
#include <unordered_set>

namespace nanika::drive {
namespace {

using http::apply_sensitive_response_headers;
using http::parse_uint64_strict;
using http::range_not_satisfiable;

crow::response storage_move_error(const std::exception& error) {
    const std::string raw_code = error.what();
    static const std::unordered_set<std::string> safe_codes{
        "STORAGE_MOVE_NOT_FOUND", "NOT_FOUND", "ACTIVE_PUBLIC_SHARE", "STORAGE_MOVE_ALREADY_ACTIVE",
        "SAME_STORAGE_TARGET", "STORAGE_MOVE_INVALID_STATE", "STORAGE_MOVE_TARGET_CONFLICT",
        "STORAGE_MOVE_TARGET_INCOMPLETE", "STORAGE_MOVE_INVALID_FAILURE", "STORAGE_MOVE_CLEANUP_PENDING",
        "STORAGE_TARGET_NOT_FOUND", "STORAGE_TARGET_UNAVAILABLE", "GOOGLE_SESSION_FAILED", "STORAGE_MOVE_RECONCILE_FAILED"
    };
    const std::string code = safe_codes.find(raw_code) != safe_codes.end()
        ? raw_code : "STORAGE_MOVE_OPERATION_FAILED";
    int status = 500;
    if (code == "STORAGE_MOVE_NOT_FOUND" || code == "NOT_FOUND" || code == "STORAGE_TARGET_NOT_FOUND") status = 404;
    else if (code == "ACTIVE_PUBLIC_SHARE" || code == "STORAGE_MOVE_ALREADY_ACTIVE" || code == "SAME_STORAGE_TARGET" ||
             code == "STORAGE_MOVE_INVALID_STATE" || code == "STORAGE_MOVE_TARGET_CONFLICT" ||
             code == "STORAGE_MOVE_TARGET_INCOMPLETE" ||
             code == "STORAGE_MOVE_INVALID_FAILURE" || code == "STORAGE_MOVE_CLEANUP_PENDING") status = 409;
    else if (code == "STORAGE_TARGET_UNAVAILABLE" || code == "GOOGLE_SESSION_FAILED" || code == "STORAGE_MOVE_RECONCILE_FAILED") status = 502;
    crow::json::wvalue body;
    body["error_code"] = code;
    body["error"] = "Operacao de armazenamento nao concluida";
    return crow::response(status, body);
}

}  // namespace

crow::response Routes::handle_start_storage_move(const crow::request& req, int file_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (file_id <= 0) return crow::response(400, R"({"error_code":"STORAGE_MOVE_NOT_FOUND"})");
    auto body = crow::json::load(req.body);
    if (!body || !body.has("target_provider") || body["target_provider"].t() != crow::json::type::String) {
        return crow::response(400, R"({"error":"JSON invalido"})");
    }
    try {
        const std::string provider = body["target_provider"].s();
        if (provider == "local" && !is_local_uploads_enabled()) {
            return crow::response(403, R"({"error":"Upload local desabilitado"})");
        }
        std::optional<uint64_t> storage_id;
        std::optional<uint64_t> available;
        if (body.has("target_external_storage_id")) {
            const int64_t value = body["target_external_storage_id"].i();
            if (value <= 0) throw std::invalid_argument("STORAGE_TARGET_NOT_FOUND");
            storage_id = static_cast<uint64_t>(value);
        }
        if (provider == "google_drive") {
            if (!gdrive_ || !storage_id.has_value()) throw std::runtime_error("STORAGE_TARGET_NOT_FOUND");
            const auto targets = gdrive_->get_storage_targets(*user);
            auto target = std::find_if(targets.begin(), targets.end(), [&](const auto& item) { return item.id == *storage_id; });
            if (target == targets.end()) throw std::runtime_error("STORAGE_TARGET_NOT_FOUND");
            if (target->status != "ready") throw std::runtime_error("STORAGE_TARGET_UNAVAILABLE");
            available = target->available_bytes;
        }
        auto result = file_mgr_->start_storage_move(*user, static_cast<uint64_t>(file_id), provider, storage_id, available);
        return crow::response(201, result);
    } catch (const std::exception& error) {
        if (std::string(error.what()).find("idx_storage_move_one_active_file") != std::string::npos) {
            return storage_move_error(std::runtime_error("STORAGE_MOVE_ALREADY_ACTIVE"));
        }
        return storage_move_error(error);
    }
}

crow::response Routes::handle_get_active_storage_moves(const crow::request& req) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try { return crow::response(200, file_mgr_->get_active_storage_moves(*user)); }
    catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_get_storage_move(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (move_id <= 0) return crow::response(400);
    try { return crow::response(200, file_mgr_->get_storage_move(*user, static_cast<uint64_t>(move_id))); }
    catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_pause_storage_move(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        file_mgr_->set_storage_move_status(*user, move_id, "paused");
        return crow::response(200, file_mgr_->get_storage_move(*user, move_id));
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_resume_storage_move(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        file_mgr_->set_storage_move_status(*user, move_id, "resume");
        return crow::response(200, file_mgr_->get_storage_move(*user, move_id));
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_cancel_storage_move(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        std::vector<std::string> additional_targets;
        struct Target { uint64_t item_id; uint64_t total_bytes; std::string role; std::string external_id; };
        std::vector<Target> targets;
        uint64_t target_storage_id = 0;
        auto body = crow::json::load(req.body.empty() ? "{}" : req.body);
        if (body && body.has("items")) {
            if (body["items"].t() != crow::json::type::List) return crow::response(400, R"({"error_code":"STORAGE_MOVE_INVALID_STATE"})");
            {
                auto conn = pool_->acquire_connection();
                pqxx::read_transaction txn(*conn);
                auto job = txn.exec("SELECT target_provider,target_external_storage_id FROM storage_move_jobs WHERE id=$1 AND user_id=$2",pqxx::params{move_id,*user});
                if (job.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
                if (job[0][0].as<std::string>() == "google_drive" && !job[0][1].is_null()) {
                    for (const auto& value : body["items"]) {
                        if (!value.has("item_id") || !value.has("target_external_file_id") ||
                            value["item_id"].t() != crow::json::type::Number || value["target_external_file_id"].t() != crow::json::type::String) {
                            throw std::invalid_argument("STORAGE_MOVE_INVALID_STATE");
                        }
                        const uint64_t item_id = value["item_id"].i();
                        auto item = txn.exec("SELECT role,total_bytes FROM storage_move_items WHERE id=$1 AND move_job_id=$2",pqxx::params{item_id,move_id});
                        if (item.empty() || !gdrive_) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
                        targets.push_back({item_id,item[0][1].as<uint64_t>(),item[0][0].as<std::string>(),value["target_external_file_id"].s()});
                    }
                    target_storage_id = job[0][1].as<uint64_t>();
                } else if (body["items"].size() > 0) {
                    throw std::invalid_argument("STORAGE_MOVE_INVALID_STATE");
                }
                txn.commit();
            }
        }
        for (const auto& target : targets) {
            if (!gdrive_ || gdrive_->validate_external_target(*user,target_storage_id,target.external_id,move_id,target.item_id,target.role) != target.total_bytes) {
                throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
            }
            additional_targets.push_back(target.external_id);
        }
        auto result = file_mgr_->cancel_storage_move(*user, move_id, additional_targets, chunker_);
        trigger_gc_cleanup();
        return crow::response(200, result);
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_clear_storage_move(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        file_mgr_->clear_storage_move(*user, move_id);
        return crow::response(204);
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_storage_move_failure(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    auto body = crow::json::load(req.body);
    if (!body || !body.has("error_code") || !body.has("stage") || !body.has("retryable") ||
        body["error_code"].t() != crow::json::type::String || body["stage"].t() != crow::json::type::String ||
        (body["retryable"].t() != crow::json::type::True && body["retryable"].t() != crow::json::type::False)) {
        return crow::response(400, R"({"error_code":"STORAGE_MOVE_INVALID_FAILURE"})");
    }
    try {
        std::vector<std::string> additional_targets;
        struct Target { uint64_t item_id; uint64_t total_bytes; std::string role; std::string external_id; };
        std::vector<Target> targets;
        uint64_t storage_id = 0;
        if (body.has("items")) {
            if (body["items"].t() != crow::json::type::List) throw std::invalid_argument("STORAGE_MOVE_INVALID_FAILURE");
            {
                auto conn = pool_->acquire_connection();
                pqxx::read_transaction txn(*conn);
                auto job = txn.exec("SELECT target_provider,target_external_storage_id FROM storage_move_jobs WHERE id=$1 AND user_id=$2",
                                    pqxx::params{move_id,*user});
                if (job.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
                if (job[0][0].as<std::string>() != "google_drive" || job[0][1].is_null()) {
                    throw std::invalid_argument("STORAGE_MOVE_INVALID_FAILURE");
                }
                for (const auto& value : body["items"]) {
                    if (!value.has("item_id") || !value.has("target_external_file_id") ||
                        value["item_id"].t() != crow::json::type::Number ||
                        value["target_external_file_id"].t() != crow::json::type::String) {
                        throw std::invalid_argument("STORAGE_MOVE_INVALID_FAILURE");
                    }
                    const uint64_t item_id = value["item_id"].i();
                    auto item = txn.exec("SELECT role,total_bytes FROM storage_move_items WHERE id=$1 AND move_job_id=$2",
                                         pqxx::params{item_id,move_id});
                    if (item.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
                    targets.push_back({item_id,item[0][1].as<uint64_t>(),item[0][0].as<std::string>(),value["target_external_file_id"].s()});
                }
                storage_id = job[0][1].as<uint64_t>();
                txn.commit();
            }
        }
        if (!body["retryable"].b()) {
            if (!targets.empty() && !gdrive_) throw std::runtime_error("STORAGE_MOVE_RECONCILE_FAILED");
            for (const auto& target : targets) {
                if (gdrive_->validate_external_target(*user,storage_id,target.external_id,move_id,target.item_id,target.role) != target.total_bytes) {
                    throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
                }
                additional_targets.push_back(target.external_id);
            }
        }
        file_mgr_->record_storage_move_failure(*user,move_id,body["error_code"].s(),body["stage"].s(),body["retryable"].b(),additional_targets,chunker_);
        trigger_gc_cleanup();
        return crow::response(200,file_mgr_->get_storage_move(*user,move_id));
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_storage_move_progress(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    auto body = crow::json::load(req.body);
    if (!body || !body.has("item_id") || !body.has("transferred_bytes")) return crow::response(400, R"({"error":"JSON invalido"})");
    try {
        const int64_t item_id = body["item_id"].i();
        const int64_t bytes = body["transferred_bytes"].i();
        if (item_id <= 0 || bytes < 0) throw std::invalid_argument("STORAGE_MOVE_INVALID_STATE");
        file_mgr_->update_storage_move_progress(*user, move_id, item_id, bytes);
        return crow::response(200, file_mgr_->get_storage_move(*user, move_id));
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_upload_storage_move_chunk(const crow::request& req, int move_id, int item_id, int chunk_index) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    if (!chunker_ || move_id <= 0 || item_id <= 0 || chunk_index < 0 || !chunker_->validate_chunk_size(req.body.size())) return crow::response(400);
    try {
        {
            auto conn = pool_->acquire_connection();
            pqxx::work txn(*conn);
            auto valid = txn.exec(
                "SELECT i.total_bytes,j.status FROM storage_move_items i JOIN storage_move_jobs j ON j.id=i.move_job_id "
                "WHERE i.id=$1 AND j.id=$2 AND j.user_id=$3 AND j.target_provider='local'",
                pqxx::params{item_id,move_id,*user});
            if (valid.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
            const uint64_t offset = static_cast<uint64_t>(chunk_index) * FileChunker::MAX_CHUNK_SIZE;
            const uint64_t total = valid[0][0].as<uint64_t>();
            if (valid[0][1].as<std::string>() == "paused" || offset > total || req.body.size() > total-offset) throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
            txn.commit();
        }
        if (!chunker_->write_move_chunk(item_id,chunk_index,req.body)) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        const uint64_t transferred = file_mgr_->record_storage_move_chunk(*user,move_id,item_id,chunk_index,req.body.size());
        crow::json::wvalue response;
        response["transferred_bytes"] = transferred;
        return crow::response(200,response);
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_get_storage_move_chunks(const crow::request& req, int move_id, int item_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        auto conn = pool_->acquire_connection();
        pqxx::work txn(*conn);
        auto owned = txn.exec("SELECT 1 FROM storage_move_items i JOIN storage_move_jobs j ON j.id=i.move_job_id WHERE i.id=$1 AND j.id=$2 AND j.user_id=$3",pqxx::params{item_id,move_id,*user});
        if (owned.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
        auto rows = txn.exec("SELECT chunk_index FROM storage_move_chunks WHERE move_item_id=$1 ORDER BY chunk_index",pqxx::params{item_id});
        std::vector<int> chunks;
        for (const auto& row : rows) chunks.push_back(row[0].as<int>());
        crow::json::wvalue response;
        response["uploaded_chunks"] = std::move(chunks);
        txn.commit();
        return crow::response(200,response);
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_get_storage_move_source(const crow::request& req, int move_id, int item_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        std::string provider;
        std::optional<uint64_t> source_storage_id;
        std::string source_external_file_id;
        uint64_t file_id = 0;
        std::string role;
        uint64_t total = 0;
        {
            auto conn = pool_->acquire_connection();
            pqxx::work txn(*conn);
            auto rows = txn.exec(
                "SELECT j.source_provider,j.source_external_storage_id,i.source_external_file_id,i.file_id,i.role,i.total_bytes "
                "FROM storage_move_items i JOIN storage_move_jobs j ON j.id=i.move_job_id WHERE j.id=$1 AND i.id=$2 AND j.user_id=$3",
                pqxx::params{move_id,item_id,*user});
            if (rows.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
            provider = rows[0][0].as<std::string>();
            if (!rows[0][1].is_null()) source_storage_id = rows[0][1].as<uint64_t>();
            if (!rows[0][2].is_null()) source_external_file_id = rows[0][2].as<std::string>();
            file_id = rows[0][3].as<uint64_t>();
            role = rows[0][4].as<std::string>();
            total = rows[0][5].as<uint64_t>();
            txn.commit();
        }
        if (provider == "google_drive") {
            if (!gdrive_ || !source_storage_id || source_external_file_id.empty()) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
            crow::json::wvalue response;
            response["provider"] = "google_drive";
            response["external_file_id"] = source_external_file_id;
            response["external_storage_id"] = static_cast<int64_t>(*source_storage_id);
            response["access_token"] = gdrive_->get_access_token_for_storage(*source_storage_id);
            response["size_bytes"] = static_cast<int64_t>(total);
            crow::response result(200, response);
            apply_sensitive_response_headers(result);
            return result;
        }
        if (!chunker_) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        const std::string range = req.get_header_value("Range");
        if (range.empty()) return crow::response(400,R"({"error":"Range obrigatorio"})");
        if (range.rfind("bytes=",0) != 0) return range_not_satisfiable(total);
        const auto dash = range.find('-',6);
        if (dash == std::string::npos || range.find(',',6) != std::string::npos || range.find('-',dash + 1) != std::string::npos) {
            return range_not_satisfiable(total);
        }
        const auto start = parse_uint64_strict(std::string_view(range).substr(6,dash-6));
        const auto requested_end = parse_uint64_strict(std::string_view(range).substr(dash + 1));
        if (!start || !requested_end || total == 0 || *start > *requested_end || *start >= total) {
            return range_not_satisfiable(total);
        }
        uint64_t end = *requested_end;
        end = std::min(end,total-1);
        const uint64_t length = end-*start+1;
        if (length > FileChunker::MAX_CHUNK_SIZE) return range_not_satisfiable(total);
        std::string data = role == "proxy"
            ? chunker_->read_proxy_file_portion(file_id,*start,length)
            : chunker_->read_file_portion(file_id,*start,length);
        const size_t data_size = data.size();
        crow::response response(206, std::move(data));
        response.set_header("Content-Type","application/octet-stream");
        response.set_header("Accept-Ranges","bytes");
        response.set_header("Content-Length",std::to_string(data_size));
        response.set_header("Content-Range","bytes "+std::to_string(*start)+"-"+std::to_string(*start+data_size-1)+"/"+std::to_string(total));
        response.set_header("Access-Control-Expose-Headers","Content-Range, Content-Length, Accept-Ranges");
        return response;
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_storage_move_target_uploaded(const crow::request& req, int move_id, int item_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    auto body = crow::json::load(req.body.empty() ? "{}" : req.body);
    try {
        std::string provider;
        std::optional<uint64_t> target_storage_id;
        std::string job_status;
        std::string role;
        uint64_t total_bytes = 0;
        std::string item_status;
        std::optional<std::string> existing_external_id;
        {
            auto conn = pool_->acquire_connection();
            pqxx::read_transaction txn(*conn);
            auto rows = txn.exec(
                "SELECT j.target_provider,j.target_external_storage_id,j.status,i.role,i.total_bytes,i.status,i.target_external_file_id "
                "FROM storage_move_items i JOIN storage_move_jobs j ON j.id=i.move_job_id "
                "WHERE i.id=$1 AND j.id=$2 AND j.user_id=$3",
                pqxx::params{item_id,move_id,*user});
            if (rows.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
            provider = rows[0][0].as<std::string>();
            if (!rows[0][1].is_null()) target_storage_id = rows[0][1].as<uint64_t>();
            job_status = rows[0][2].as<std::string>();
            role = rows[0][3].as<std::string>();
            total_bytes = rows[0][4].as<uint64_t>();
            item_status = rows[0][5].as<std::string>();
            if (!rows[0][6].is_null()) existing_external_id = rows[0][6].as<std::string>();
            txn.commit();
        }
        if (job_status == "cancelled" || job_status == "failed") {
            throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
        }
        std::optional<std::string> external_id;
        if (provider == "google_drive") {
            if (!body || !body.has("target_external_file_id") || body["target_external_file_id"].t() != crow::json::type::String || std::string(body["target_external_file_id"].s()).empty()) {
                throw std::invalid_argument("STORAGE_MOVE_TARGET_INCOMPLETE");
            }
            external_id = body["target_external_file_id"].s();
            if (item_status == "target_uploaded" || item_status == "completed") {
                if (!existing_external_id || *existing_external_id != *external_id) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
                file_mgr_->mark_storage_move_item_uploaded(*user,move_id,item_id,external_id);
                return crow::response(200,file_mgr_->get_storage_move(*user,move_id));
            }
            if (job_status == "completed" || job_status == "cleanup_pending" || job_status == "committing") throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
            if (!gdrive_ || !target_storage_id || gdrive_->validate_external_target(*user,*target_storage_id,*external_id,move_id,item_id,role) != total_bytes) {
                throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
            }
        } else {
            if (!body || body.t() != crow::json::type::Object || body.has("target_external_file_id")) throw std::invalid_argument("STORAGE_MOVE_TARGET_INCOMPLETE");
            if (item_status == "target_uploaded" || item_status == "completed") {
                file_mgr_->mark_storage_move_item_uploaded(*user,move_id,item_id,std::nullopt);
                return crow::response(200,file_mgr_->get_storage_move(*user,move_id));
            }
            if (job_status == "completed" || job_status == "cleanup_pending" || job_status == "committing") throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
            if (!chunker_ || chunker_->get_move_file_size(item_id) != total_bytes) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        }
        file_mgr_->mark_storage_move_item_uploaded(*user,move_id,item_id,external_id);
        return crow::response(200,file_mgr_->get_storage_move(*user,move_id));
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_reconcile_storage_move(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        struct Item { uint64_t id; std::string role; uint64_t total_bytes; std::string status; };
        std::vector<Item> items;
        uint64_t target_storage_id = 0;
        {
            auto conn = pool_->acquire_connection();
            pqxx::read_transaction txn(*conn);
            auto job = txn.exec("SELECT target_provider,target_external_storage_id,status FROM storage_move_jobs WHERE id=$1 AND user_id=$2",pqxx::params{move_id,*user});
            if (job.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
            if (job[0][0].as<std::string>() != "google_drive" || job[0][1].is_null()) throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
            const std::string job_status = job[0][2].as<std::string>();
            if (job_status == "cancelled" || job_status == "failed" || job_status == "completed" || job_status == "cleanup_pending" || job_status == "committing") throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
            target_storage_id = job[0][1].as<uint64_t>();
            for (const auto& row : txn.exec("SELECT id,role,total_bytes,status FROM storage_move_items WHERE move_job_id=$1 ORDER BY id",pqxx::params{move_id})) {
                items.push_back({row[0].as<uint64_t>(),row[1].as<std::string>(),row[2].as<uint64_t>(),row[3].as<std::string>()});
            }
            txn.commit();
        }
        for (const auto& item : items) {
            if (item.status == "target_uploaded" || item.status == "completed") continue;
            if (!gdrive_) throw std::runtime_error("STORAGE_MOVE_RECONCILE_FAILED");
            const auto matches = gdrive_->find_external_targets(*user,target_storage_id,move_id,item.id,item.role,item.total_bytes);
            if (matches.empty()) continue;
            for (size_t index = 1; index < matches.size(); ++index) {
                auto cleanup = pool_->acquire_connection();
                pqxx::work cleanup_txn(*cleanup);
                cleanup_txn.exec("INSERT INTO pending_external_deletions(external_file_id,external_storage_id,move_job_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",pqxx::params{matches[index],target_storage_id,move_id});
                cleanup_txn.commit();
                trigger_gc_cleanup();
            }
            file_mgr_->mark_storage_move_item_uploaded(*user,move_id,item.id,matches.front());
        }
        return crow::response(200,file_mgr_->get_storage_move(*user,move_id));
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_create_storage_move_google_session(const crow::request& req, int move_id, int item_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        if (!gdrive_) throw std::runtime_error("GOOGLE_SESSION_FAILED");
        uint64_t storage_id = 0;
        uint64_t size = 0;
        std::string status;
        std::string role;
        {
            auto conn = pool_->acquire_connection();
            pqxx::work txn(*conn);
            auto rows = txn.exec(
                "SELECT j.target_external_storage_id,i.total_bytes,j.status,i.role FROM storage_move_items i JOIN storage_move_jobs j ON j.id=i.move_job_id "
                "WHERE j.id=$1 AND i.id=$2 AND j.user_id=$3 AND j.target_provider='google_drive'",
                pqxx::params{move_id,item_id,*user});
            if (rows.empty() || rows[0][0].is_null()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
            storage_id = rows[0][0].as<uint64_t>();
            size = rows[0][1].as<uint64_t>();
            status = rows[0][2].as<std::string>();
            role = rows[0][3].as<std::string>();
            txn.commit();
        }
        if (status == "paused" || status == "cancelled" || status == "completed" || status == "cleanup_pending" || status == "committing" || status == "target_uploaded") throw std::runtime_error("STORAGE_MOVE_INVALID_STATE");
        const std::string origin = req.get_header_value("Origin");
        if (!origin.empty() && !CustomCorsMiddleware::origin_allowed(origin)) {
            throw std::runtime_error("CORS_ORIGIN_NOT_ALLOWED");
        }
        auto session = gdrive_->create_resumable_session(*user,storage_id,size,move_id,item_id,role,origin);
        crow::json::wvalue response;
        response["session_uri"] = session.session_uri;
        response["access_token"] = session.access_token;
        crow::response result(200, response);
        apply_sensitive_response_headers(result);
        return result;
    } catch (const std::exception& error) { return storage_move_error(error); }
}

crow::response Routes::handle_complete_storage_move(const crow::request& req, int move_id) {
    auto user = authenticate_request(req);
    if (!user) return crow::response(401, R"({"error":"Token ausente ou invalido"})");
    try {
        if (!chunker_) throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
        if (!req.body.empty()) {
            auto body = crow::json::load(req.body);
            if (!body || body.t() != crow::json::type::Object || body.size() != 0) {
                return crow::response(400, R"({"error_code":"STORAGE_MOVE_INVALID_STATE"})");
            }
        }
        struct Item { bool has_external_id; };
        std::string status;
        std::string provider;
        std::vector<Item> items;
        {
            auto conn = pool_->acquire_connection();
            pqxx::work txn(*conn);
            auto jobs = txn.exec("SELECT status,target_provider,target_external_storage_id FROM storage_move_jobs WHERE id=$1 AND user_id=$2",pqxx::params{move_id,*user});
            if (jobs.empty()) throw std::runtime_error("STORAGE_MOVE_NOT_FOUND");
            status = jobs[0][0].as<std::string>();
            provider = jobs[0][1].as<std::string>();
            if (status != "completed" && status != "cleanup_pending") {
                for (const auto& row : txn.exec("SELECT target_external_file_id FROM storage_move_items WHERE move_job_id=$1 AND status='target_uploaded' ORDER BY id",pqxx::params{move_id})) {
                    items.push_back({!row[0].is_null()});
                }
            }
            txn.commit();
        }
        if (status == "completed") {
            return crow::response(200,file_mgr_->complete_storage_move(*user,move_id,*chunker_));
        }
        if (status == "cleanup_pending") {
            trigger_gc_cleanup();
            return crow::response(200,file_mgr_->complete_storage_move(*user,move_id,*chunker_));
        }
        for (const auto& item : items) {
            if (provider == "google_drive") {
                if (!item.has_external_id) {
                    throw std::runtime_error("STORAGE_MOVE_TARGET_INCOMPLETE");
                }
            }
        }
        auto result = file_mgr_->complete_storage_move(*user,move_id,*chunker_);
        trigger_gc_cleanup();
        return crow::response(200,result);
    } catch (const std::exception& error) { return storage_move_error(error); }
}

void Routes::register_storage_moves(NanikaCrowApp& app) {
    CROW_ROUTE(app, "/files/<int>/storage-moves").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int file_id) { return handle_start_storage_move(req,file_id); });

    CROW_ROUTE(app, "/storage-moves/active").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req) { return handle_get_active_storage_moves(req); });

    CROW_ROUTE(app, "/storage-moves/<int>").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int move_id) { return handle_get_storage_move(req,move_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/pause").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int move_id) { return handle_pause_storage_move(req,move_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/resume").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int move_id) { return handle_resume_storage_move(req,move_id); });

    CROW_ROUTE(app, "/storage-moves/<int>").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int move_id) { return handle_cancel_storage_move(req,move_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/clear").methods(crow::HTTPMethod::Delete)
    ([this](const crow::request& req, int move_id) { return handle_clear_storage_move(req,move_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/failure").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int move_id) { return handle_storage_move_failure(req,move_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/progress").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int move_id) { return handle_storage_move_progress(req,move_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/items/<int>/chunks/<int>").methods(crow::HTTPMethod::Put)
    ([this](const crow::request& req, int move_id, int item_id, int chunk_index) { return handle_upload_storage_move_chunk(req,move_id,item_id,chunk_index); });

    CROW_ROUTE(app, "/storage-moves/<int>/items/<int>/uploaded-chunks").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int move_id, int item_id) { return handle_get_storage_move_chunks(req,move_id,item_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/items/<int>/source").methods(crow::HTTPMethod::Get)
    ([this](const crow::request& req, int move_id, int item_id) { return handle_get_storage_move_source(req,move_id,item_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/items/<int>/target-uploaded").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int move_id, int item_id) { return handle_storage_move_target_uploaded(req,move_id,item_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/reconcile").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int move_id) { return handle_reconcile_storage_move(req,move_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/items/<int>/google-session").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int move_id, int item_id) { return handle_create_storage_move_google_session(req,move_id,item_id); });

    CROW_ROUTE(app, "/storage-moves/<int>/complete").methods(crow::HTTPMethod::Post)
    ([this](const crow::request& req, int move_id) { return handle_complete_storage_move(req,move_id); });
}

}  // namespace nanika::drive
