#include "app/DeploymentConfig.hpp"
#include "utils.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <cstdlib>
#include <regex>
#include <stdexcept>

namespace {

std::string trim_lower(std::string_view raw) {
    size_t start = 0;
    while (start < raw.size() && std::isspace(static_cast<unsigned char>(raw[start]))) {
        ++start;
    }
    size_t end = raw.size();
    while (end > start && std::isspace(static_cast<unsigned char>(raw[end - 1]))) {
        --end;
    }
    std::string out(raw.substr(start, end - start));
    std::transform(out.begin(), out.end(), out.begin(), [](unsigned char ch) {
        return static_cast<char>(std::tolower(ch));
    });
    return out;
}

std::string read_env_or_dotenv(const char* name, const std::string& default_val) {
    if (const char* value = std::getenv(name)) {
        return std::string(value);
    }
    return Utils::get().get_var(name, default_val);
}

bool parse_bool_flag(const std::string& raw, bool default_val) {
    const std::string normalized = trim_lower(raw);
    if (normalized.empty()) return default_val;
    if (normalized == "true" || normalized == "1") return true;
    if (normalized == "false" || normalized == "0") return false;
    throw std::invalid_argument("INVALID_BOOLEAN_FLAG");
}

} // namespace

ServerCapabilities ServerCapabilities::for_public() noexcept {
    ServerCapabilities caps;
    caps.mode = DeploymentMode::Public;
    caps.local_storage.uploads_enabled = false;
    caps.local_storage.quota_override_bytes = std::nullopt;
    caps.kasumi_vault_routes_enabled = false;
    return caps;
}

ServerCapabilities ServerCapabilities::for_self_hosted(
    bool local_uploads,
    std::optional<uint64_t> quota_override) noexcept {
    ServerCapabilities caps;
    caps.mode = DeploymentMode::SelfHosted;
    caps.local_storage.uploads_enabled = local_uploads;
    caps.local_storage.quota_override_bytes = quota_override;
    caps.kasumi_vault_routes_enabled = true;
    return caps;
}

DeploymentMode DeploymentConfig::parse_mode(std::string_view raw) {
    const std::string normalized = trim_lower(raw);
    if (normalized.empty() || normalized == "public") {
        return DeploymentMode::Public;
    }
    if (normalized == "self-hosted") {
        return DeploymentMode::SelfHosted;
    }
    throw std::invalid_argument("INVALID_DEPLOYMENT_MODE");
}

std::optional<uint64_t> DeploymentConfig::parse_local_quota_bytes(std::string_view raw) {
    const std::string normalized = trim_lower(raw);
    if (normalized.empty() || normalized == "0" || normalized == "unlimited") {
        return 0ULL;
    }
    uint64_t parsed = 0;
    const auto result = std::from_chars(
        normalized.data(), normalized.data() + normalized.size(), parsed, 10);
    if (result.ec != std::errc{} || result.ptr != normalized.data() + normalized.size()) {
        throw std::invalid_argument("INVALID_LOCAL_QUOTA_BYTES");
    }
    return parsed;
}

std::string DeploymentConfig::upload_origin_from_environment() {
    auto value = read_env_or_dotenv("NANIKA_UPLOAD_ORIGIN", "");
    if (value.empty()) throw std::invalid_argument("NANIKA_UPLOAD_ORIGIN é obrigatória.");

    static const std::regex origin(R"(https://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::([0-9]{1,5}))?/?)");
    std::smatch match;
    if (!std::regex_match(value, match, origin)) {
        throw std::invalid_argument("NANIKA_UPLOAD_ORIGIN deve ser uma origem HTTPS.");
    }
    if (match[1].matched) {
        const int port = std::stoi(match[1].str());
        if (port < 1 || port > 65535) throw std::invalid_argument("Porta inválida em NANIKA_UPLOAD_ORIGIN.");
    }
    if (value.back() == '/') value.pop_back();
    const auto host = [](const std::string& url) {
        const auto scheme = url.find("://");
        const auto start = scheme == std::string::npos ? 0 : scheme + 3;
        const auto end = url.find_first_of("/?#", start);
        auto authority = trim_lower(url.substr(start, end - start));
        if (!authority.empty() && authority.front() == '[') {
            return authority.substr(0, authority.find(']') + 1);
        }
        authority = authority.substr(0, authority.find(':'));
        while (!authority.empty() && authority.back() == '.') authority.pop_back();
        return authority;
    };
    const auto instance = read_env_or_dotenv("NANIKA_INSTANCE_URL", "");
    if (!instance.empty() && host(instance) == host(value)) {
        throw std::invalid_argument("O upload exige um domínio separado da instância.");
    }
    return value;
}

bool DeploymentConfig::pubshare_enabled_from_environment() {
    return parse_bool_flag(read_env_or_dotenv("PUBSHARE_ENABLED", "true"), true);
}

DeploymentConfig DeploymentConfig::from_environment() {
    (void)upload_origin_from_environment();
    DeploymentConfig config;
    const std::string raw_mode = read_env_or_dotenv("NANIKA_DEPLOYMENT_MODE", "");
    config.mode = parse_mode(raw_mode);
    const bool pubshare_enabled = pubshare_enabled_from_environment();

    if (config.mode == DeploymentMode::Public) {
        config.capabilities = ServerCapabilities::for_public();
        config.capabilities.pubshare_enabled = pubshare_enabled;
        return config;
    }

    const std::string raw_local_uploads = read_env_or_dotenv("NANIKA_LOCAL_UPLOADS", "true");
    const bool local_uploads = parse_bool_flag(raw_local_uploads, true);
    const std::string raw_quota = read_env_or_dotenv("NANIKA_LOCAL_QUOTA_BYTES", "0");
    const std::optional<uint64_t> quota_override = parse_local_quota_bytes(raw_quota);

    config.capabilities = ServerCapabilities::for_self_hosted(local_uploads, quota_override);
    config.capabilities.pubshare_enabled = pubshare_enabled;
    config.capabilities.kasumi_sa_key_file =
        read_env_or_dotenv("NANIKA_KASUMI_GDRIVE_SA_FILE", "");
    return config;
}
