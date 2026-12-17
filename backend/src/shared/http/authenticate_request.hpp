#pragma once

#include "crow_all.h"

#include <cstdint>
#include <functional>
#include <optional>

namespace nanika::http {

using AuthenticateRequest = std::function<std::optional<uint64_t>(const crow::request&)>;

}  // namespace nanika::http
