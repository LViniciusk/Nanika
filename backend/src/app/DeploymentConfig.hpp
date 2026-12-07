#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

enum class DeploymentMode {
    Public,
    SelfHosted,
};

struct LocalStoragePolicy {
    bool uploads_enabled = false;
    // std::nullopt = fallback to users.max_storage_bytes (preserves unit test defaults)
    // 0            = unlimited local storage (quota enforcement bypassed)
    // > 0          = explicit global cap in bytes via NANIKA_LOCAL_QUOTA_BYTES
    std::optional<uint64_t> quota_override_bytes = std::nullopt;

    uint64_t effective_max_bytes(uint64_t user_db_max_bytes) const noexcept {
        return quota_override_bytes.has_value() ? *quota_override_bytes : user_db_max_bytes;
    }

    bool is_unlimited(uint64_t user_db_max_bytes) const noexcept {
        return effective_max_bytes(user_db_max_bytes) == 0;
    }
};

struct ServerCapabilities {
    DeploymentMode mode = DeploymentMode::Public;
    LocalStoragePolicy local_storage{};
    bool kasumi_vault_routes_enabled = false;
    bool pubshare_enabled = true;
    std::string kasumi_sa_key_file;

    bool is_self_hosted() const noexcept {
        return mode == DeploymentMode::SelfHosted;
    }

    static ServerCapabilities for_public() noexcept;
    static ServerCapabilities for_self_hosted(
        bool local_uploads = true,
        std::optional<uint64_t> quota_override = 0) noexcept;
};

struct DeploymentConfig {
    DeploymentMode mode = DeploymentMode::Public;
    ServerCapabilities capabilities{};

    static DeploymentMode parse_mode(std::string_view raw);
    static std::optional<uint64_t> parse_local_quota_bytes(std::string_view raw);
    static std::string upload_origin_from_environment();
    static bool pubshare_enabled_from_environment();
    static DeploymentConfig from_environment();
};
