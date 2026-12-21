#pragma once

#include "app/CrowApp.hpp"

class DatabasePool;

namespace nanika::system {

void register_routes(NanikaCrowApp& app, DatabasePool* pool, bool pubshare_enabled = true);

}  // namespace nanika::system
